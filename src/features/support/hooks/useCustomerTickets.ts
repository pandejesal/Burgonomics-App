import { useState, useCallback, useEffect, useRef } from "react";
import { toast } from "sonner";
import { toUserMessage } from "@/core/errors/userMessages";
import { fail, ok, type ApiResult } from "@/core/network/http";
import { isSvgEvidenceFile, supportService } from "@/features/support/services/supportService";
import { outletConfigService } from "@/features/stores/services/outletConfigService";
import { useAuthStore } from "@/features/auth/state/authStore";
import type { TicketMessage, TicketReadRow } from "@/features/support/services/ticketReads";

export type TicketCategory =
  "LATE_DELIVERY" | "MISSING_ITEM" | "FOOD_QUALITY" | "WRONG_ORDER" | "PAYMENT_ISSUE" | "OTHER";

export type TicketStatus = "OPEN" | "IN_PROGRESS" | "RESOLVED" | "ESCALATED";

export interface CustomerTicket {
  id: string;
  ticketNumber: string;
  orderId?: string;
  orderShortCode?: string;
  category: TicketCategory;
  categoryLabel: string;
  description: string;
  /** Storage-backed evidence URLs (https only — never base64 data-URLs). */
  photos: string[];
  status: TicketStatus;
  priority: "normal" | "urgent";
  escalationLevel: 1 | 2 | 3;
  branchId?: string;
  managerResponse?: string;
  /** Staff/customer conversation from the server timeline. */
  messages?: TicketMessage[];
  createdAt: string;
  resolvedAt?: string;
  /**
   * Backend-provided response SLA in minutes. Null when the backend did
   * not supply one — UI gates ALL SLA copy on this field.
   */
  slaMinutes?: number | null;
}

export interface CreateTicketParams {
  orderId?: string;
  orderShortCode?: string;
  category: TicketCategory;
  description: string;
  /** Already-uploaded remote URLs (https). Data-URLs are dropped, never stored. */
  photos?: string[];
  /** Local files to upload to Storage before the ticket POST. */
  photoFiles?: File[];
  /**
   * Explicit caller confirmation to proceed when photo upload fails: the
   * ticket is then posted with only any pre-existing remote `photos`.
   * Defaults to false — a failed upload fails the whole submission so the
   * caller keeps the form (and its files) and can retry or remove them.
   */
  submitWithoutPhotos?: boolean;
  branchId?: string;
  /**
   * Store picked in the form when no active store exists. Resolved to its
   * server-owned branchId via checkout-config — never sent as the branchId.
   */
  storeId?: string;
  /**
   * Retry key for this submission, minted by the form (CreateTicketForm) and
   * kept across retries of the same draft. The server derives the ticket id
   * from it, so a retry after a lost response returns the ticket it already
   * wrote instead of creating a second one. Absent = the service derives one.
   */
  idempotencyKey?: string;
}

export type CreateTicketFailureCode =
  | "VALIDATION_FAILED"
  | "PHOTO_UPLOAD_FAILED"
  | "BRANCH_UNRESOLVED"
  | "SUBMIT_FAILED"
  | "TICKET_IDEMPOTENCY_CONFLICT";

export interface CreateTicketError {
  code: CreateTicketFailureCode;
  /** Customer-safe copy (never raw server/exception text). */
  message: string;
}

export interface CreateTicketResult {
  success: boolean;
  ticket?: CustomerTicket;
  error?: CreateTicketError;
}

const CATEGORY_LABELS: Record<TicketCategory, string> = {
  LATE_DELIVERY: "Delayed Delivery",
  MISSING_ITEM: "Missing Item in Package",
  FOOD_QUALITY: "Food Quality (Cold/Soggy)",
  WRONG_ORDER: "Wrong Item / Order Delivered",
  PAYMENT_ISSUE: "Payment / Duplicate Charge",
  OTHER: "General Query or Feedback",
};

/**
 * Maps the backend's category enum (createTicketSchema: wrong_item,
 * late_delivery, food_quality, payment_issue, app_bug, general_inquiry) onto the
 * customer UI's vocabulary. Unknown values fall back to OTHER rather than
 * inventing a category.
 */
export function categoryFromBackend(raw: string | undefined): TicketCategory {
  switch (raw) {
    case "late_delivery":
      return "LATE_DELIVERY";
    case "wrong_item":
      return "WRONG_ORDER";
    case "food_quality":
      return "FOOD_QUALITY";
    case "payment_issue":
      return "PAYMENT_ISSUE";
    default:
      return "OTHER";
  }
}

const LEGACY_TICKETS_KEY = "burgonomics_customer_tickets";
/**
 * Must match the listener/read page size (`ticketReads.ts` MAX_TICKETS = 50).
 * It used to be 20 while the server returned 50, so tickets 21-50 were fetched,
 * then silently dropped from BOTH the rendered list and the offline cache.
 */
const MAX_CACHED_TICKETS = 50;

// Loop 35: a single global key leaked drafts across users on shared devices.
// Scope by user id; guests keep the legacy key. Never migrate the legacy key
// into a signed-in scope — that would copy one user's drafts to another.
export const ticketsKeyFor = (uid?: string | null) =>
  uid ? `${LEGACY_TICKETS_KEY}:${uid}` : LEGACY_TICKETS_KEY;

/** Remote evidence URLs only — base64 data-URLs are never valid photo refs. */
export function isRemotePhotoUrl(url: unknown): url is string {
  return typeof url === "string" && /^https:\/\//.test(url);
}

function isValidCachedTicket(v: unknown): v is CustomerTicket {
  if (!v || typeof v !== "object") return false;
  const t = v as Record<string, unknown>;
  return (
    typeof t.id === "string" &&
    typeof t.ticketNumber === "string" &&
    typeof t.categoryLabel === "string" &&
    typeof t.description === "string" &&
    typeof t.createdAt === "string" &&
    (t.status === "OPEN" ||
      t.status === "IN_PROGRESS" ||
      t.status === "RESOLVED" ||
      t.status === "ESCALATED")
  );
}

// Thread entries kept in the cache: enough for the last known conversation
// without letting a tampered cache blow the localStorage quota (20 tickets ×
// 50 messages × 2000 chars stays bounded).
const MAX_CACHED_MESSAGES = 50;
const MAX_MESSAGE_TEXT = 2000;
const MAX_MESSAGE_ID = 128;
const MAX_MESSAGE_AUTHOR = 120;

/**
 * Shape-check one cached thread entry. The cache is user-editable local
 * storage, so only entries that still look like a customer-visible
 * TicketMessage survive:
 * - id: non-empty string (used as the React key),
 * - sender/role: `authorRole` ("customer" | "support"; `role` accepted as the
 *   legacy alias),
 * - text: non-empty string, capped at the server's 2000-char limit,
 * - timestamp: `at` (or legacy `timestamp`) parseable to a real date,
 * - visibility: missing = legacy customer-visible (same rule as
 *   ticketReads.timelineMessages); "internal" and any unknown value are
 *   dropped so a staff-only note can never render to the customer.
 */
function sanitizeCachedMessage(v: unknown): TicketMessage | null {
  if (!v || typeof v !== "object") return null;
  const m = v as Record<string, unknown>;
  if (m.visibility !== undefined && m.visibility !== "customer") return null;
  const id = typeof m.id === "string" ? m.id.trim().slice(0, MAX_MESSAGE_ID) : "";
  const rawRole = m.authorRole ?? m.role;
  const authorRole: TicketMessage["authorRole"] | null =
    rawRole === "customer" ? "customer" : rawRole === "support" ? "support" : null;
  const text = typeof m.text === "string" ? m.text.trim() : "";
  const rawAt =
    typeof m.at === "string" ? m.at : typeof m.timestamp === "string" ? m.timestamp : "";
  const atMs = Date.parse(rawAt);
  if (!id || !authorRole || !text || !Number.isFinite(atMs)) return null;
  const authorName =
    typeof m.authorName === "string" && m.authorName.trim()
      ? m.authorName.trim().slice(0, MAX_MESSAGE_AUTHOR)
      : authorRole === "customer"
        ? "You"
        : "Support";
  return {
    id,
    authorName,
    authorRole,
    text: text.slice(0, MAX_MESSAGE_TEXT),
    at: new Date(atMs).toISOString(),
  };
}

/**
 * Validate, de-duplicate (by id) and cap a cached ticket thread. A malformed
 * value is an empty thread, never a crash. Exported for tests.
 */
export function sanitizeCachedMessages(raw: unknown): TicketMessage[] {
  if (!Array.isArray(raw)) return [];
  // A cached thread is stored oldest -> newest. Keep the NEWEST cap, matching
  // the live append's `slice(-MAX_CACHED_MESSAGES)`: the old cap kept the
  // OLDEST 50, so an offline cold start hid the most recent (often the only
  // unread) support reply. Duplicates are de-duplicated keeping the LAST
  // occurrence, so the surviving order stays chronological.
  const byId = new Map<string, TicketMessage>();
  for (const entry of raw) {
    const message = sanitizeCachedMessage(entry);
    if (!message) continue;
    byId.delete(message.id);
    byId.set(message.id, message);
  }
  return [...byId.values()].slice(-MAX_CACHED_MESSAGES);
}

/**
 * Sanitize a cached ticket list: keep only valid shapes, drop base64
 * photo payloads (quota + honesty), validate/preserve the last known thread
 * (the expanded row renders it while a refresh is pending), cap length.
 * Exported for tests.
 */
export function sanitizeCachedTickets(parsed: unknown): CustomerTicket[] {
  if (!Array.isArray(parsed)) return [];
  return (parsed as unknown[])
    .filter(isValidCachedTicket)
    .map((t) => ({
      ...t,
      photos: Array.isArray(t.photos) ? t.photos.filter(isRemotePhotoUrl).slice(0, 3) : [],
      messages: sanitizeCachedMessages(t.messages),
      slaMinutes:
        typeof t.slaMinutes === "number" && Number.isFinite(t.slaMinutes) && t.slaMinutes > 0
          ? t.slaMinutes
          : null,
    }))
    .slice(0, MAX_CACHED_TICKETS);
}

export function readCachedTickets(storageKey: string): CustomerTicket[] {
  // The pre-scoping global key must never render under any session: on a
  // shared device it holds whichever user was active before uid scoping
  // landed, so reading it after sign-out (or as a guest) leaks their tickets.
  if (storageKey === LEGACY_TICKETS_KEY) return [];
  try {
    const stored = localStorage.getItem(storageKey);
    // No seed: fresh installs start with []. The cache holds only
    // server-confirmed tickets from prior sessions on this device.
    if (!stored) return [];
    const parsed: unknown = JSON.parse(stored);
    // Cache-shape guard: a corrupt / non-array payload must not poison
    // the hook. Clear the bad key so the next read starts clean.
    if (!Array.isArray(parsed)) {
      localStorage.removeItem(storageKey);
      return [];
    }
    return sanitizeCachedTickets(parsed);
  } catch {
    // A JSON.parse failure (truncated/foreign payload) is a corrupt cache, not
    // an empty one: clear it, otherwise every cold start re-parses garbage.
    try {
      localStorage.removeItem(storageKey);
    } catch {
      // Storage unavailable: nothing to clear.
    }
    return [];
  }
}

function persistTickets(storageKey: string, tickets: CustomerTicket[]) {
  // Never write the global legacy key (see readCachedTickets): a guest or
  // pre-scoping session must not recreate a cross-user readable cache.
  if (storageKey === LEGACY_TICKETS_KEY) return;
  try {
    localStorage.setItem(storageKey, JSON.stringify(tickets.slice(0, MAX_CACHED_TICKETS)));
  } catch (e) {
    console.warn("Failed to persist tickets:", e);
  }
}

export type PhotoResolution =
  { ok: true; photoUrls: string[] } | { ok: false; error: CreateTicketError };

/**
 * Uploaded-evidence memo, per File object for this session.
 *
 * A failed submit is retried with the SAME File objects; the old path uploaded
 * them again under a fresh `new_<timestamp>` prefix every attempt, leaving an
 * orphaned Storage object per retry (and duplicate evidence for one draft).
 * Uploading once and reusing the https URL removes both, without touching the
 * ticket's own retry/idempotency contract.
 */
const uploadedEvidenceUrls = new WeakMap<File, string>();

/**
 * Resolve the evidence URLs for a ticket submission. Uploads `photoFiles`
 * (capped at 3 alongside any pre-existing remote photos) and fails typed
 * when any chosen file does not come back as an https URL — unless the
 * caller explicitly confirmed `submitWithoutPhotos`, in which case only
 * the pre-existing remote URLs are kept. Extracted from the hook so the
 * decision is unit-testable without rendering it.
 */
export async function resolveTicketPhotoUrls(args: {
  existingPhotos?: string[];
  photoFiles?: File[];
  submitWithoutPhotos?: boolean;
}): Promise<PhotoResolution> {
  const existing = (args.existingPhotos ?? []).filter(isRemotePhotoUrl).slice(0, 3);
  const files = args.photoFiles ?? [];
  if (files.length === 0) return { ok: true, photoUrls: existing };

  // Photo gate (mirrors the form + Storage rules, enforced here so direct
  // callers cannot bypass it): images only, <= 5MB each, and never more
  // files than the slots remaining alongside pre-existing photos — excess
  // uploads beyond the cap were previously dropped silently by slice(0, 3).
  const gateFailed =
    files.length > 3 - existing.length ||
    files.some(
      (f) =>
        typeof f.type !== "string" ||
        !f.type.startsWith("image/") ||
        isSvgEvidenceFile(f) ||
        f.size > 5 * 1024 * 1024,
    );
  const cachedUrls = files.map((file) => uploadedEvidenceUrls.get(file) ?? null);
  const missingFiles = files.filter((_, index) => cachedUrls[index] === null);
  let uploadFailed = false;
  if (!gateFailed && missingFiles.length > 0) {
    const fresh = await supportService
      .uploadEvidence(missingFiles, `new_${Date.now()}`)
      .then((upload) => (upload.success ? upload.data.filter(isRemotePhotoUrl) : null))
      .catch(() => null);
    if (!fresh || fresh.length !== missingFiles.length) {
      uploadFailed = true;
    } else {
      // Map the fresh URLs back onto their files IN ORDER (the uploader answers
      // one URL per file it was given) and memoize the confirmed https URL.
      let next = 0;
      files.forEach((file, index) => {
        if (cachedUrls[index] !== null) return;
        const url = fresh[next];
        next += 1;
        if (typeof url === "string" && isRemotePhotoUrl(url)) {
          uploadedEvidenceUrls.set(file, url);
          cachedUrls[index] = url;
        }
      });
    }
  } else if (gateFailed) {
    uploadFailed = true;
  }
  // Every file must now hold a confirmed https URL (fresh or memoized).
  if (!uploadFailed && !cachedUrls.every((url): url is string => typeof url === "string")) {
    uploadFailed = true;
  }
  const uploadedUrls = uploadFailed ? null : (cachedUrls as string[]);

  if (!uploadFailed && uploadedUrls) {
    return { ok: true, photoUrls: [...existing, ...uploadedUrls].slice(0, 3) };
  }
  if (args.submitWithoutPhotos) {
    // Explicit confirmation: drop only the failed uploads, keep any
    // pre-existing remote evidence already attached.
    console.error("[support] photo upload failed; submitting without the new photos.");
    return { ok: true, photoUrls: existing };
  }
  return {
    ok: false,
    error: {
      code: "PHOTO_UPLOAD_FAILED",
      message:
        "Photo upload failed — your ticket was not submitted. Your photos are still attached: try again, or remove them to submit without photos.",
    },
  };
}

/**
 * Union a server thread with the locally rendered one, append-only.
 *
 * The server read replaces the thread wholesale. If a refresh started BEFORE a
 * reply committed and lands AFTER the local append, a plain replace erased the
 * just-sent reply from the UI and cache. Support messages are append-only and
 * id-addressed, so union by id (server copy wins on a duplicate) and sort by
 * time; this never resurrects a message the server actually removed.
 */
export function mergeThreadMessages(
  server: readonly TicketMessage[] | null | undefined,
  local: readonly TicketMessage[] | null | undefined,
): TicketMessage[] {
  const serverList = Array.isArray(server) ? server : [];
  const seen = new Set(serverList.map((message) => message.id));
  const kept = (Array.isArray(local) ? local : []).filter(
    (message) => message && typeof message.id === "string" && !seen.has(message.id),
  );
  return [...serverList, ...kept]
    .sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0))
    .slice(-MAX_CACHED_MESSAGES);
}

/**
 * Merge a fresh server snapshot over the previously rendered list. The
 * server is the source of truth for every field its read carries
 * (category, timestamps, priority, attachments, manager response, SLA):
 * cached values only fill fields the read does not provide
 * (orderShortCode, escalationLevel), never override or resurrect server
 * values the server no longer returns. Rows absent from the snapshot are
 * retained only when created locally in this hook lifetime at/after the
 * read started — a merely future-dated cache entry must not survive every
 * refresh. Pure (the locally-created map is read, not mutated); exported
 * for tests.
 */
export function mergeServerTickets(
  prev: readonly CustomerTicket[],
  rows: readonly TicketReadRow[],
  locallyCreated: ReadonlyMap<string, number>,
  readStartedAt: number,
): CustomerTicket[] {
  const prevById = new Map(prev.map((t) => [t.id, t]));
  const merged: CustomerTicket[] = rows.map((row) => {
    const cached = prevById.get(row.id);
    const status: TicketStatus =
      row.status === "RESOLVED"
        ? "RESOLVED"
        : row.status === "IN_PROGRESS"
          ? "IN_PROGRESS"
          : row.status === "ESCALATED"
            ? "ESCALATED"
            : "OPEN";
    const serverCategory = categoryFromBackend(row.category);
    const rowCreatedMs = Date.parse(row.createdAt);
    return {
      id: row.id,
      ticketNumber: row.ticketNumber || cached?.ticketNumber || row.id.toUpperCase(),
      orderId: row.orderId ?? cached?.orderId,
      orderShortCode: cached?.orderShortCode,
      category: serverCategory,
      categoryLabel: CATEGORY_LABELS[serverCategory],
      description: row.description || cached?.description || row.subject,
      photos: row.attachments.filter(isRemotePhotoUrl).slice(0, 3),
      status,
      priority: row.priority === "urgent" ? "urgent" : "normal",
      escalationLevel: cached?.escalationLevel ?? 1,
      branchId: row.branchId ?? cached?.branchId,
      managerResponse: row.managerResponse,
      messages: mergeThreadMessages(row.messages, cached?.messages),
      createdAt:
        Number.isFinite(rowCreatedMs) && rowCreatedMs > 0
          ? row.createdAt
          : (cached?.createdAt ?? row.createdAt),
      resolvedAt: status === "RESOLVED" ? (row.resolvedAt ?? cached?.resolvedAt) : undefined,
      // The ticket read carries no SLA field, so the cached backend-provided
      // SLA is still the only known value (null when none was ever supplied).
      slaMinutes: cached?.slaMinutes ?? null,
    };
  });
  const serverIds = new Set(merged.map((t) => t.id));
  const retained = prev
    .filter((t) => {
      if (serverIds.has(t.id)) return false;
      const localMs = locallyCreated.get(t.id);
      return localMs !== undefined && localMs >= readStartedAt;
    })
    .sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0));
  return [...retained, ...merged].slice(0, MAX_CACHED_TICKETS);
}

interface ScopedTicketsState {
  scope: string;
  tickets: CustomerTicket[];
}
interface ScopedFlagState {
  scope: string;
  value: boolean;
}
interface ScopedErrorState {
  scope: string;
  value: string | null;
}
const EMPTY_TICKETS: CustomerTicket[] = [];

export function useCustomerTickets() {
  // Server is the source of truth. localStorage is a read-through cache
  // of the last server-confirmed list for offline reads only.
  const uid = useAuthStore((s) => s.user?.id) ?? null;
  const storageKey = ticketsKeyFor(uid);
  // Every piece of account-owned state is stamped with the scope that
  // produced it. On an identity switch the state still belongs to the old
  // scope during the render before effects run: derived values treat that
  // mismatch as empty/null/false synchronously, so another account's tickets,
  // listError or loading flag are never rendered even for one frame.
  const [ticketsState, setTicketsState] = useState<ScopedTicketsState>(() => ({
    scope: storageKey,
    tickets: readCachedTickets(storageKey),
  }));
  const [loadingState, setLoadingState] = useState<ScopedFlagState>(() => ({
    scope: storageKey,
    value: false,
  }));
  const [errorState, setErrorState] = useState<ScopedErrorState>(() => ({
    scope: storageKey,
    value: null,
  }));
  const [submittingState, setSubmittingState] = useState<ScopedFlagState>(() => ({
    scope: storageKey,
    value: false,
  }));

  const tickets = ticketsState.scope === storageKey ? ticketsState.tickets : EMPTY_TICKETS;
  const isLoading = loadingState.scope === storageKey && loadingState.value;
  const listError = errorState.scope === storageKey ? errorState.value : null;
  const isSubmitting = submittingState.scope === storageKey && submittingState.value;

  // P1 privacy/data-loss fences for refresh (and create):
  // - generationRef: bumped per refresh; only the latest generation may
  //   write tickets/listError/loading or persist. A previous account's
  //   in-flight read must never overwrite the new account's list.
  // - storageKeyRef: latest rendered key (written during render so an async
  //   completion always compares against the CURRENT account, never the
  //   account captured when the request started).
  // - locallyCreatedRef: id -> local insertion ms for tickets created in
  //   this hook lifetime, so a refresh whose server snapshot predates the
  //   creation does not drop the just-created row when its response lands.
  const generationRef = useRef(0);
  const storageKeyRef = useRef(storageKey);
  storageKeyRef.current = storageKey;
  const locallyCreatedRef = useRef(new Map<string, number>());
  // One owner per ticket reply: a double tap shares the in-flight promise
  // instead of posting the same message twice (same pattern as authStore's
  // request/verify owners).
  const replyInFlightRef = useRef(new Map<string, Promise<ApiResult<TicketMessage>>>());
  // One in-flight creation per identical intent (category + order +
  // description): a double submit before `isSubmitting` re-renders must not
  // upload photos twice or POST two tickets. Released on settle so a
  // deliberate retry after failure still works.
  const createInFlightRef = useRef(new Map<string, Promise<CreateTicketResult>>());

  // Invalidate any in-flight refresh on unmount.
  useEffect(
    () => () => {
      generationRef.current += 1;
    },
    [],
  );

  // Initial server sync: the Firestore-backed read wins; client-known detail
  // (category, photos, priority) is preserved by id for tickets created here.
  // A failed read surfaces as listError so the UI can offer Retry — it must
  // NEVER look like "you have no tickets".
  const refresh = useCallback(async () => {
    const capturedKey = storageKey;
    const generation = ++generationRef.current;
    const readStartedAt = Date.now();
    const isCurrent = () =>
      generationRef.current === generation && storageKeyRef.current === capturedKey;
    setLoadingState({ scope: capturedKey, value: true });
    setErrorState({ scope: capturedKey, value: null });
    try {
      const res = await supportService.listTickets(uid ?? "");
      // Stale response (superseded refresh or account switch): discard
      // entirely — no state write, no persist under either key.
      if (!isCurrent()) return;
      if (!res.success) {
        setErrorState({
          scope: capturedKey,
          value: res.error.message || "Could not load tickets. Please try again.",
        });
        return;
      }
      setTicketsState((prev) => {
        // Re-check generation/account inside the updater: React may run it
        // after an account switch landed between the await check above and
        // this render, and the stale account's rows must never be applied
        // (or persisted) under the new account.
        if (!isCurrent()) return prev;
        const base = prev.scope === capturedKey ? prev.tickets : readCachedTickets(capturedKey);
        const next = mergeServerTickets(base, res.data, locallyCreatedRef.current, readStartedAt);
        for (const row of res.data) locallyCreatedRef.current.delete(row.id);
        persistTickets(capturedKey, next);
        return { scope: capturedKey, tickets: next };
      });
    } catch (err) {
      if (!isCurrent()) return;
      // A thrown read is still a failure, reported honestly.
      setErrorState({
        scope: capturedKey,
        value:
          err instanceof Error
            ? "Could not load tickets. Please try again."
            : "Could not load tickets. Please try again.",
      });
    } finally {
      if (isCurrent()) setLoadingState({ scope: capturedKey, value: false });
    }
  }, [storageKey]);

  // Scope change: synchronously-derived values above already hide the old
  // account; this effect loads ONLY the new scope's cache and clears stale
  // error/loading/submitting flags before the new refresh starts.
  useEffect(() => {
    setTicketsState((prev) =>
      prev.scope === storageKey
        ? prev
        : { scope: storageKey, tickets: readCachedTickets(storageKey) },
    );
    setErrorState((prev) =>
      prev.scope === storageKey ? prev : { scope: storageKey, value: null },
    );
    setLoadingState((prev) =>
      prev.scope === storageKey ? prev : { scope: storageKey, value: false },
    );
    setSubmittingState((prev) =>
      prev.scope === storageKey ? prev : { scope: storageKey, value: false },
    );
  }, [storageKey]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const runCreateTicket = useCallback(
    async (params: CreateTicketParams): Promise<CreateTicketResult> => {
      if (!params.category) {
        const message = "Please select an issue category";
        toast.error(message);
        return { success: false, error: { code: "VALIDATION_FAILED", message } };
      }
      if (!params.description || params.description.trim().length < 10) {
        const message = "Please describe your issue (at least 10 characters)";
        toast.error(message);
        return { success: false, error: { code: "VALIDATION_FAILED", message } };
      }

      setSubmittingState({ scope: storageKey, value: true });
      try {
        // 1. Storage-backed photo evidence — never base64-in-localStorage.
        // A failed (or partial) upload fails the whole submission by
        // default: the typed PHOTO_UPLOAD_FAILED result leaves the caller's
        // form and files untouched so the user can retry, remove a photo,
        // or explicitly resubmit with submitWithoutPhotos. It never posts a
        // ticket silently missing the evidence the user attached.
        const photoResolution = await resolveTicketPhotoUrls({
          existingPhotos: params.photos,
          photoFiles: params.photoFiles,
          submitWithoutPhotos: params.submitWithoutPhotos,
        });
        if (!photoResolution.ok) {
          toast.error(photoResolution.error.message);
          return { success: false, error: photoResolution.error };
        }
        const photoUrls = photoResolution.photoUrls;

        // 2. Server POST is the ticket creation — the LIVE
        // POST /tickets/create backend (no local fabrication). Category and
        // branch map onto the server's createTicketSchema; identity comes
        // from the signed-in session (server binds customerId to the caller).
        const serverCategory =
          params.category === "LATE_DELIVERY"
            ? "late_delivery"
            : params.category === "MISSING_ITEM" || params.category === "WRONG_ORDER"
              ? "wrong_item"
              : params.category === "FOOD_QUALITY"
                ? "food_quality"
                : params.category === "PAYMENT_ISSUE"
                  ? "payment_issue"
                  : "general_inquiry";
        const sessionUser = useAuthStore.getState().user;
        const { useStoreSelection } = await import("@/features/stores/state/storeStore");
        const activeStore = useStoreSelection.getState().activeStore;
        // No active store must not be a dead end when the ticket is about a
        // known order: that order carries the server-written branchId (and,
        // failing that, its store snapshot id, resolvable via the same
        // checkout-config lookup). Look it up here too so direct callers
        // that only pass orderId still route correctly.
        let orderBranchId: string | undefined;
        let orderStoreId: string | undefined;
        if (params.orderId) {
          try {
            const { useOrdersStore } = await import("@/features/orders/state/ordersStore");
            const order = useOrdersStore.getState().byId[params.orderId];
            orderBranchId = order?.branchId?.trim() ? order.branchId.trim() : undefined;
            const snapshotId = order?.store?.id;
            orderStoreId =
              typeof snapshotId === "string" && snapshotId.trim() ? snapshotId.trim() : undefined;
          } catch {
            // Cache unreadable: fall through to the picked/active store.
          }
        }
        // Branch link from checkout-config (server-owned), never from the
        // store document. Precedence: caller/order branchId, then a store
        // picked in the form, then the active store, then the order's store.
        const pickedStoreId = params.storeId?.trim() ? params.storeId.trim() : undefined;
        const candidateStoreIds = [
          ...new Set(
            [pickedStoreId, activeStore?.id, orderStoreId].filter(
              (id): id is string => !!id?.trim(),
            ),
          ),
        ];
        let resolvedBranchId =
          (params.branchId?.trim() ? params.branchId.trim() : undefined) ?? orderBranchId ?? "";
        for (const storeId of candidateStoreIds) {
          if (resolvedBranchId) break;
          resolvedBranchId = (await outletConfigService.resolveBranchId(storeId)) ?? "";
        }
        if (!resolvedBranchId) {
          // The server's createTicketSchema requires branchId (min 1). Sending
          // "" produced an opaque 400; point at the in-form remedy instead.
          const message =
            "Pick the store this ticket is about, or select an order above, so we can route it to the right team.";
          toast.error(message);
          return { success: false, error: { code: "BRANCH_UNRESOLVED", message } };
        }
        const res = await supportService.submitTicketToLiveBackend({
          customerName: sessionUser?.name || sessionUser?.phone || "Customer",
          customerPhone: sessionUser?.phone,
          orderId: params.orderId,
          branchId: resolvedBranchId,
          category: serverCategory,
          priority:
            params.category === "PAYMENT_ISSUE" || params.category === "WRONG_ORDER"
              ? "urgent"
              : "medium",
          subject: CATEGORY_LABELS[params.category],
          description: params.description.trim(),
          attachments: photoUrls,
          idempotencyKey: params.idempotencyKey,
        });
        if (!res.success) {
          // P1-8: log only the failure code — server messages may echo
          // submitted PII (phone/description); never the toast, never logs.
          console.error("[support] ticket submit failed:", res.error.code);
          const message = toUserMessage(res);
          toast.error(message);
          const code: CreateTicketFailureCode =
            res.error.code === "TICKET_IDEMPOTENCY_CONFLICT"
              ? "TICKET_IDEMPOTENCY_CONFLICT"
              : "SUBMIT_FAILED";
          return { success: false, error: { code, message } };
        }

        const server = res.data;
        const serverCreatedAt =
          typeof server.createdAt === "number" ? new Date(server.createdAt) : null;
        const createdAt =
          serverCreatedAt && Number.isFinite(serverCreatedAt.getTime())
            ? serverCreatedAt.toISOString()
            : typeof server.createdAt === "string"
              ? server.createdAt
              : new Date().toISOString();
        const newTicket: CustomerTicket = {
          id: server.id,
          ticketNumber: server.ticketNumber ?? server.id.toUpperCase(),
          orderId: params.orderId,
          orderShortCode: params.orderShortCode || params.orderId?.slice(-6).toUpperCase(),
          category: params.category,
          categoryLabel: CATEGORY_LABELS[params.category],
          description: params.description.trim(),
          photos: photoUrls,
          status: "OPEN",
          priority:
            params.category === "PAYMENT_ISSUE" || params.category === "WRONG_ORDER"
              ? "urgent"
              : "normal",
          escalationLevel: 1,
          branchId: resolvedBranchId || undefined,
          messages: [],
          createdAt,
          slaMinutes: null,
        };

        locallyCreatedRef.current.set(newTicket.id, Date.now());
        setTicketsState((prev) => {
          // Account switched while submitting: never prepend/persist the
          // previous user's ticket into the current account's list/cache.
          // (The ticket still exists server-side under its own account.)
          if (storageKeyRef.current !== storageKey) return prev;
          const base = prev.scope === storageKey ? prev.tickets : readCachedTickets(storageKey);
          const next = [newTicket, ...base.filter((t) => t.id !== newTicket.id)].slice(
            0,
            MAX_CACHED_TICKETS,
          );
          persistTickets(storageKey, next);
          return { scope: storageKey, tickets: next };
        });
        // The live backend sends no SLA field — generic confirmation only,
        // never an invented response-time promise.
        toast.success(
          `Support Ticket #${newTicket.ticketNumber} raised! Our store team has been notified.`,
        );
        return { success: true, ticket: newTicket };
      } catch {
        const message = "Failed to submit support ticket";
        toast.error(message);
        return { success: false, error: { code: "SUBMIT_FAILED", message } };
      } finally {
        setSubmittingState((prev) =>
          storageKeyRef.current === storageKey ? { scope: storageKey, value: false } : prev,
        );
      }
    },
    [storageKey],
  );

  const createTicket = useCallback(
    (params: CreateTicketParams): Promise<CreateTicketResult> => {
      const key = ticketCreateIntentKey(storageKey, params);
      const existing = createInFlightRef.current.get(key);
      if (existing) return existing;
      const run = runCreateTicket(params);
      createInFlightRef.current.set(key, run);
      const release = () => {
        if (createInFlightRef.current.get(key) === run) createInFlightRef.current.delete(key);
      };
      void run.then(release, release);
      return run;
    },
    [runCreateTicket],
  );

  /**
   * Replies in-thread through POST /tickets/message (the LIVE route). The
   * server derives identity from the verified token and defaults visibility
   * to "customer", so only the text is sent. On success the stored message is
   * appended to the rendered thread (and the cache) immediately; on failure
   * the list is untouched and the caller keeps the draft.
   */
  const replyToTicket = useCallback(
    (ticketId: string, text: string): Promise<ApiResult<TicketMessage>> => {
      const cleanText = text.trim();
      if (!ticketId) {
        return Promise.resolve(
          fail(
            "TICKET_MESSAGE_FAILED",
            "We couldn't find that ticket. Please refresh and try again.",
          ),
        );
      }
      if (!cleanText) {
        return Promise.resolve(
          fail("TICKET_MESSAGE_EMPTY", "Please write a reply before sending."),
        );
      }
      if (cleanText.length > MAX_MESSAGE_TEXT) {
        return Promise.resolve(
          fail("TICKET_MESSAGE_TOO_LONG", "Replies are limited to 2000 characters."),
        );
      }
      if (!uid) {
        return Promise.resolve(fail("AUTH_REQUIRED", "Please sign in to reply to this ticket."));
      }
      // Single-flight per TICKET + TEXT. Keying only by ticket id made a second
      // reply with DIFFERENT text share the first attempt's promise: it was
      // never sent, yet the composer cleared the draft because it saw success.
      const flightKey = `${ticketId}\u0000${cleanText}`;
      const inFlight = replyInFlightRef.current.get(flightKey);
      if (inFlight) return inFlight;

      const run = (async (): Promise<ApiResult<TicketMessage>> => {
        const res = await supportService.replyToTicket({ ticketId, text: cleanText });
        if (!res.success) return res;
        const message = res.data;
        setTicketsState((prev) => {
          // Account switched while the reply was in flight: never append or
          // persist the previous account's message under the new one.
          if (storageKeyRef.current !== storageKey) return prev;
          const base = prev.scope === storageKey ? prev.tickets : readCachedTickets(storageKey);
          let changed = false;
          const next = base.map((t) => {
            if (t.id !== ticketId) return t;
            const thread = t.messages ?? [];
            if (thread.some((m) => m.id === message.id)) return t;
            changed = true;
            // A customer reply REOPENS a terminal ticket server-side, so the
            // cached row must stop claiming RESOLVED/ESCALATED. The exact
            // reopened tier is server-owned; IN_PROGRESS is the honest local
            // state until the next refresh.
            const terminal = t.status === "RESOLVED";
            return {
              ...t,
              ...(terminal ? { status: "IN_PROGRESS" as TicketStatus, resolvedAt: undefined } : {}),
              messages: [...thread, message].slice(-MAX_CACHED_MESSAGES),
            };
          });
          if (!changed)
            return prev.scope === storageKey ? prev : { scope: storageKey, tickets: base };
          persistTickets(storageKey, next);
          return { scope: storageKey, tickets: next };
        });
        return ok(message);
      })();

      replyInFlightRef.current.set(flightKey, run);
      const release = () => {
        if (replyInFlightRef.current.get(flightKey) === run) {
          replyInFlightRef.current.delete(flightKey);
        }
      };
      // Both branches release; a rejection is still delivered to the caller.
      void run.then(release, release);
      return run;
    },
    [storageKey, uid],
  );

  return {
    tickets,
    isLoading,
    listError,
    isSubmitting,
    createTicket,
    replyToTicket,
    refresh,
    categoryLabels: CATEGORY_LABELS,
  };
}

/**
 * One in-flight creation per identical intent AND account scope. The storage
 * key is part of the identity so an account switch cannot return A's ticket
 * result to B's identical-looking submission.
 */
export function ticketCreateIntentKey(
  storageKey: string,
  params: {
    category: string;
    orderId?: string | null;
    description?: string | null;
  },
): string {
  return `${storageKey}|${params.category}|${params.orderId ?? ""}|${params.description?.trim() ?? ""}`;
}

export default useCustomerTickets;
