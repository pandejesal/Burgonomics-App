/**
 * SupportService — live-backend implementation of the REAL routes.
 *
 * ROUTE AUDIT (backend functions/src/index.ts registers 52 routes):
 *   LIVE  POST /tickets/create    (requireAuth, createTicketSchema) index.ts:1105
 *         → submitTicketToLiveBackend below. Response is the stored
 *           support_tickets document (tickets.service.ts createTicket 364-392).
 *   LIVE  reads of support_tickets for the owner → Firestore, not HTTP
 *         (services/ticketReads.ts); no GET ticket route exists.
 *   DEAD  GET  /v1/support/faqs | channels | issue-categories
 *   DEAD  POST /v1/support/tickets
 *   DEAD  POST /v1/support/feedback
 *         None of the /v1/support/* paths exist. They used to 404 into an
 *         empty list or a locally fabricated success; each now fails honestly.
 *
 * Honesty contract (H-R4/H-R6/H-R7, M12/M13):
 * - No mock FAQs, channels, or categories, and no fake "empty" success either:
 *   a missing route is a reported failure the UI renders with Retry.
 * - SLA/response-time copy is NEVER invented here. Ticket responses may
 *   carry a backend SLA field (`slaMinutes`); callers gate all SLA wording
 *   on its presence.
 * - Photo evidence is uploaded to Firebase Storage (storage-backed URLs).
 *   Base64 data-URLs are never produced or persisted by this module.
 */
import { fail, ok, type ApiResult } from "@/core/network/http";
import { fetchWithTimeout } from "@/core/network/fetchWithTimeout";
import { auth } from "@/core/config/firebase";
import { FunctionsBaseNotConfiguredError, defaultFunctionsBase } from "@/core/config/functionsBase";
import { logger } from "@/core/logging/logger";
import { fetchMyTickets, type TicketReadRow } from "@/features/support/services/ticketReads";
import type {
  BackendTicket,
  FaqItem,
  FeedbackInput,
  FeedbackRecord,
  IssueCategory,
  SupportChannel,
  SupportTicket,
  SupportTicketInput,
} from "@/features/support/models";

/** Raw ticket shape returned by POST/GET /v1/support/tickets (B5-S1 contract). */
export interface BackendTicketResponse {
  ticket?: BackendTicket;
  id?: string;
  ticketNumber?: string;
  ticket_number?: string;
  status?: string;
  createdAt?: string | number;
  created_at?: string | number;
  slaMinutes?: number;
  sla_minutes?: number;
  responseSlaMinutes?: number;
}

/** Backend SLA in minutes, or null when the backend did not provide one. */
export function extractSlaMinutes(raw: BackendTicketResponse | null | undefined): number | null {
  if (!raw) return null;
  const nested = raw.ticket;
  const candidates = [
    raw.slaMinutes,
    raw.sla_minutes,
    raw.responseSlaMinutes,
    nested?.slaMinutes,
    nested?.sla_minutes,
  ];
  for (const c of candidates) {
    if (typeof c === "number" && Number.isFinite(c) && c > 0) return c;
  }
  return null;
}

function normalizeTicketId(raw: BackendTicketResponse, fallback: string): string {
  const nested = raw.ticket;
  const id =
    nested?.id ??
    (typeof raw.id === "string" ? raw.id : undefined) ??
    (typeof nested?.id === "string" ? nested.id : undefined);
  return id || fallback;
}

function normalizeTicketNumber(raw: BackendTicketResponse, fallback: string): string {
  const nested = raw.ticket;
  return (
    nested?.ticketNumber ??
    raw.ticketNumber ??
    raw.ticket_number ??
    nested?.ticket_number ??
    fallback
  );
}

function normalizeStatus(raw: BackendTicketResponse): SupportTicket["status"] {
  const nested = raw.ticket;
  const s = (nested?.status ?? raw.status ?? "open").toLowerCase();
  if (s === "in_progress" || s === "in-progress" || s === "progress") return "in_progress";
  if (s === "resolved" || s === "closed" || s === "done") return "resolved";
  return "open";
}

function normalizeCreatedAt(raw: BackendTicketResponse): number {
  const nested = raw.ticket;
  const v = nested?.createdAt ?? raw.createdAt ?? raw.created_at;
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
  }
  return Date.now();
}

function isChannel(v: unknown): v is SupportChannel {
  if (!v || typeof v !== "object") return false;
  const c = v as Record<string, unknown>;
  return typeof c.id === "string" && typeof c.label === "string" && typeof c.kind === "string";
}

function isFaq(v: unknown): v is FaqItem {
  if (!v || typeof v !== "object") return false;
  const f = v as Record<string, unknown>;
  return typeof f.id === "string" && typeof f.question === "string" && typeof f.answer === "string";
}

function isIssueCategory(v: unknown): v is IssueCategory {
  if (!v || typeof v !== "object") return false;
  const c = v as Record<string, unknown>;
  return typeof c.id === "string" && typeof c.label === "string";
}

/** Best-effort Firebase ID token for authenticated support calls. */
async function authHeaders(): Promise<Record<string, string>> {
  try {
    const token = await auth.currentUser?.getIdToken();
    if (token) return { Authorization: `Bearer ${token}` };
  } catch {
    // Offline / token fetch failed — server decides as unauthenticated.
  }
  return {};
}

/**
 * Base URL of the live Cloud Functions backend. Single-sourced through
 * `defaultFunctionsBase()`, so the env override / project id resolution is
 * shared with every other caller and a build that configured nothing fails
 * closed instead of naming the owner's production project.
 */
function liveFunctionsBase(): string {
  return defaultFunctionsBase();
}

/**
 * Auth + App Check headers for a live Cloud Functions call. Single-sourced so
 * every route (tickets, feedback) attests identically — an un-attested route
 * would fail the moment App Check is enforced.
 */
async function liveCallHeaders(): Promise<Record<string, string>> {
  const headers = await authHeaders();
  try {
    const { getAppCheckToken } = await import("@/core/config/firebase");
    const appCheckToken = await getAppCheckToken();
    if (appCheckToken) headers["X-Firebase-AppCheck"] = appCheckToken;
  } catch {
    // Attestation unavailable — server runs monitor mode until enforced.
  }
  return headers;
}

/** Input shape for the LIVE POST /tickets/message route (server schema). */
export interface LiveTicketReplyInput {
  ticketId: string;
  /** Message text only. Visibility is server-defaulted to "customer". */
  text: string;
  /**
   * Optional retry key. When omitted the service derives a stable one for this
   * intent (see supportWriteIdempotencyKey), so a retry after a timeout still
   * converges on the same stored message.
   */
  idempotencyKey?: string;
}

/** The stored customer-visible message a successful reply returns. */
export interface LiveTicketReply {
  id: string;
  authorName: string;
  authorRole: "customer";
  text: string;
  /** ISO string. */
  at: string;
}

/** Input shape for the LIVE POST /tickets/create route (server schema). */
export interface LiveTicketSubmitInput {
  customerName: string;
  customerPhone?: string;
  orderId?: string;
  branchId: string;
  category:
    | "wrong_item"
    | "late_delivery"
    | "food_quality"
    | "payment_issue"
    | "app_bug"
    | "general_inquiry";
  priority?: "low" | "medium" | "high" | "urgent";
  subject: string;
  description: string;
  attachments?: string[];
  /**
   * Optional retry key. When omitted the service derives a stable one for this
   * intent (see supportWriteIdempotencyKey), so a retry after a timeout still
   * converges on the same ticket instead of creating a second one.
   */
  idempotencyKey?: string;
}

/**
 * In-flight dedupe for the three server-write routes (feedback, ticket
 * create, ticket reply). While an identical write is already running, a
 * second caller (double-tap, double-invoke) joins the same request instead
 * of posting a duplicate. The entry releases on settle, so a deliberate
 * retry after a failure still goes through.
 *
 * RESIDUAL CLOSED BY THE KEY BELOW: in-flight dedupe only covers two requests
 * whose lifetimes overlap. A request that COMMITTED but whose response was lost
 * (fetch timeout, dropped connection, app backgrounded) released the entry on
 * settle, so the user's retry posted the same intent a SECOND time and the
 * server minted a second ticket / reply / feedback row. The idempotency key
 * below (plus the server's keyed doc ids) closes that gap.
 */
const supportWriteInFlight = new Map<string, Promise<unknown>>();

function dedupeSupportWrite<T>(key: string, run: () => Promise<T>): Promise<T> {
  const existing = supportWriteInFlight.get(key) as Promise<T> | undefined;
  if (existing) return existing;
  const promise = run();
  supportWriteInFlight.set(key, promise);
  const release = () => {
    if (supportWriteInFlight.get(key) === promise) supportWriteInFlight.delete(key);
  };
  void promise.then(release, release);
  return promise;
}

/**
 * Account scope for the in-flight dedupe map. Without it, account A's identical
 * feedback in flight made account B (same terminal, quick switch) receive A's
 * promise/record and show success while B's write never happened. The server
 * hashes the uid into the doc id, so REPLAY was already safe; sharing was not.
 */
function supportWriteScope(): string {
  const uid = auth?.currentUser?.uid;
  return typeof uid === "string" && uid ? uid : "anon";
}

/**
 * IDEMPOTENCY KEYS (retry-safe support writes).
 *
 * The server derives the document id of a keyed write from
 * sha256(uid + ":" + key) — same key, same document; different user, different
 * document. The client's job is therefore simple: use ONE key per submission
 * INTENT and keep using it until the server confirms the write.
 *
 * Lifecycle (see supportWriteIdempotencyKey / forgetSupportWriteIdempotencyKey):
 * - first attempt: no cached key -> generate one and remember it;
 * - timeout / network failure / 5xx: the key STAYS cached, so every retry of
 *   the same intent reuses it (a retry that already wrote the document gets
 *   that same document back instead of a duplicate);
 * - success: the key is forgotten, so a genuinely NEW submission (or the same
 *   feedback filed again tomorrow) gets a fresh one.
 *
 * The remembered-key table is bounded: it is a retry window, not a submission
 * log. `SUPPORT_IDEMPOTENCY_WINDOW_MS` expires stale entries, and the oldest
 * entries are evicted past `SUPPORT_IDEMPOTENCY_MAX_KEYS`.
 */
export const SUPPORT_IDEMPOTENCY_WINDOW_MS = 10 * 60 * 1000;
const SUPPORT_IDEMPOTENCY_MAX_KEYS = 50;

const supportWriteKeys = new Map<string, { key: string; createdAt: number }>();

/** A UUID-shaped key on every platform (crypto.randomUUID when available). */
export function createSupportIdempotencyKey(): string {
  const webCrypto = typeof globalThis !== "undefined" ? globalThis.crypto : undefined;
  if (webCrypto && typeof webCrypto.randomUUID === "function") {
    try {
      return webCrypto.randomUUID();
    } catch {
      // Fall through: some webviews expose randomUUID but refuse it without a
      // secure context.
    }
  }
  if (webCrypto && typeof webCrypto.getRandomValues === "function") {
    try {
      const bytes = new Uint8Array(16);
      webCrypto.getRandomValues(bytes);
      const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
      return `rk_${hex}`;
    } catch {
      // Fall through to the Math.random fallback.
    }
  }
  // Last resort (no Web Crypto at all): still random enough to tell two
  // submissions apart, and the server only requires 8-128 URL-safe chars.
  return `rk_${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`.slice(
    0,
    40,
  );
}

function pruneSupportWriteKeys(now: number): void {
  for (const [signature, entry] of supportWriteKeys) {
    if (now - entry.createdAt > SUPPORT_IDEMPOTENCY_WINDOW_MS) {
      supportWriteKeys.delete(signature);
    }
  }
  while (supportWriteKeys.size > SUPPORT_IDEMPOTENCY_MAX_KEYS) {
    const oldest = [...supportWriteKeys.entries()].sort(
      (a, b) => a[1].createdAt - b[1].createdAt,
    )[0];
    if (!oldest) break;
    supportWriteKeys.delete(oldest[0]);
  }
}

/**
 * The key for this submission intent. Returns the cached key when a previous
 * attempt of the SAME signature has not been confirmed yet (retry), otherwise
 * mints a new one and caches it until a success forgets it.
 */
export function supportWriteIdempotencyKey(namespace: string, signature: string): string {
  const now = Date.now();
  pruneSupportWriteKeys(now);
  const cacheKey = `${namespace}:${signature}`;
  const entry = supportWriteKeys.get(cacheKey);
  if (entry) return entry.key;
  const key = createSupportIdempotencyKey();
  supportWriteKeys.set(cacheKey, { key, createdAt: now });
  return key;
}

/** The server confirmed this intent: the next submission needs a fresh key. */
export function forgetSupportWriteIdempotencyKey(namespace: string, signature: string): void {
  supportWriteKeys.delete(`${namespace}:${signature}`);
}

/** Test seam: drop every remembered key (never used by production code). */
export function resetSupportWriteIdempotencyKeys(): void {
  supportWriteKeys.clear();
}

/**
 * Intent signature: what makes two requests "the same submission". Volatile
 * fields stay OUT on purpose — photo evidence URLs are re-uploaded to fresh
 * paths on every attempt, so including them would defeat the whole point.
 */
function intentSignature(parts: unknown[]): string {
  return JSON.stringify(parts);
}

/**
 * Storage rules exclude SVG (an executable document rendered in the partner
 * console). Reject it locally by declared MIME OR filename, so a `.svg`
 * disguised as `image/png` cannot pass the pre-upload gate.
 */
export function isSvgEvidenceFile(
  file: { type?: unknown; name?: unknown } | null | undefined,
): boolean {
  const type = typeof file?.type === "string" ? file.type : "";
  const name = typeof file?.name === "string" ? file.name : "";
  return /^image\/svg/i.test(type) || /\.svg$/i.test(name.trim());
}

export const HEIC_EVIDENCE_ERROR_MESSAGE =
  "That photo is in HEIC format. Please choose a JPG, PNG or WebP photo.";

/**
 * HEIC/HEIF (iPhone's default camera format) is not converted by our WebP
 * pipeline and Chrome/Windows staff consoles cannot render it. Reject by
 * declared MIME (including sequences) OR filename extension, since iOS/Android
 * pickers frequently hand over HEIC files with an empty `type`.
 */
export function isHeicEvidenceFile(
  file: { type?: unknown; name?: unknown } | null | undefined,
): boolean {
  const type = typeof file?.type === "string" ? file.type.split(";")[0].trim() : "";
  const name = typeof file?.name === "string" ? file.name : "";
  return /^image\/hei[cf](?:-sequence)?$/i.test(type) || /\.hei[cf]$/i.test(name.trim());
}

const MAX_EVIDENCE_BYTES = 5 * 1024 * 1024;
/** Fallback to unconverted original is allowed strictly below 1 MB. */
const SMALL_IMAGE_FALLBACK_BYTES = 1024 * 1024;
const WEBP_ENCODE_QUALITY = 0.82;
const WEBP_SOURCE_MIMES = new Set(["image/jpeg", "image/jpg", "image/png", "image/webp"]);

class EvidenceConversionError extends Error {}

function canvasToWebpBlob(
  width: number,
  height: number,
  draw: (ctx: CanvasRenderingContext2D) => void,
): Promise<Blob> {
  return new Promise((resolve, reject) => {
    if (typeof document === "undefined" || width <= 0 || height <= 0) {
      reject(new Error("Canvas unavailable"));
      return;
    }
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx || typeof canvas.toBlob !== "function") {
      reject(new Error("Canvas 2D unavailable"));
      return;
    }
    try {
      draw(ctx);
      canvas.toBlob(
        (blob) => {
          // Browsers without a WebP encoder may silently hand back a PNG Blob;
          // never upload those bytes under a .webp name or image/webp type.
          if (!blob || blob.size === 0 || blob.type.toLowerCase() !== "image/webp") {
            reject(new Error("WebP encoding unavailable"));
            return;
          }
          resolve(blob);
        },
        "image/webp",
        WEBP_ENCODE_QUALITY,
      );
    } catch (err) {
      reject(err);
    }
  });
}

/** Decode JPEG/PNG/WebP with EXIF orientation applied and re-encode as WebP. */
async function convertEvidenceToWebp(file: File): Promise<Blob> {
  if (typeof Blob === "undefined" || !(file instanceof Blob)) {
    throw new Error("Not a decodable Blob");
  }
  if (typeof globalThis.createImageBitmap === "function") {
    const bitmap = await globalThis.createImageBitmap(file, { imageOrientation: "from-image" });
    try {
      return await canvasToWebpBlob(bitmap.width, bitmap.height, (ctx) => {
        ctx.drawImage(bitmap, 0, 0);
      });
    } finally {
      bitmap.close?.();
    }
  }
  if (
    typeof Image === "undefined" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function" ||
    typeof URL.revokeObjectURL !== "function"
  ) {
    throw new Error("Image decoder unavailable");
  }
  const objectUrl = URL.createObjectURL(file);
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("Image decode failed"));
      img.src = objectUrl;
    });
    // Modern browsers apply EXIF orientation when decoding HTMLImageElement.
    return await canvasToWebpBlob(
      image.naturalWidth || image.width,
      image.naturalHeight || image.height,
      (ctx) => {
        ctx.drawImage(image, 0, 0);
      },
    );
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

interface PreparedEvidence {
  body: Blob | File;
  name: string;
  contentType: string;
}

function originalEvidenceName(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64) || "photo.jpg";
}

function webpEvidenceName(name: string): string {
  const stem = name
    .replace(/\.[^.]*$/, "")
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .slice(0, 58);
  return `${stem || "photo"}.webp`;
}

/**
 * Conversion policy (ledger P-65 / references/image_storage.md):
 * - JPEG/PNG/WebP are converted to `.webp` (`image/webp`, quality 0.82) via
 *   canvas, honouring EXIF orientation; the result must be <= 5 MB.
 * - Chosen failure mode is an HONEST fallback, not silent relabelling: if
 *   conversion fails and the untouched original is <1 MB and already allowed
 *   by storage.rules (non-SVG image/*, <=5 MB), upload the original bytes under
 *   their original filename and real contentType. Otherwise fail closed with a
 *   retryable error BEFORE any Storage write (so multi-photo uploads never
 *   partially commit because photo #2 failed to convert).
 * - Other non-SVG images (e.g. animated GIF) and non-image types are NOT WebP
 *   converted: non-images stay rejected by the gate; GIF keeps its original
 *   bytes/extension because canvas flattening would destroy animation.
 */
async function prepareEvidenceUpload(file: File): Promise<PreparedEvidence> {
  if (isHeicEvidenceFile(file)) {
    throw new EvidenceConversionError("HEIC evidence is not supported");
  }
  const mime = file.type.toLowerCase();
  if (!WEBP_SOURCE_MIMES.has(mime)) {
    return { body: file, name: originalEvidenceName(file.name), contentType: file.type };
  }
  try {
    const webp = await convertEvidenceToWebp(file);
    if (webp.size <= 0 || webp.size > MAX_EVIDENCE_BYTES) {
      throw new EvidenceConversionError("Converted image exceeds storage cap");
    }
    return { body: webp, name: webpEvidenceName(file.name), contentType: "image/webp" };
  } catch {
    const rulesAllowOriginal =
      file.size < SMALL_IMAGE_FALLBACK_BYTES &&
      file.size <= MAX_EVIDENCE_BYTES &&
      mime.startsWith("image/") &&
      !isSvgEvidenceFile(file) &&
      !isHeicEvidenceFile(file);
    if (rulesAllowOriginal) {
      return { body: file, name: originalEvidenceName(file.name), contentType: file.type };
    }
    throw new EvidenceConversionError("Photo conversion failed");
  }
}

const supportServiceImpl = {
  /**
   * ROUTE AUDIT: no HTTP route lists a customer's tickets either.
   *
   * `GET /v1/support/tickets` never existed; this used to swallow the 404 and
   * return `ok([])`, which is exactly the false empty state that hid a
   * customer's own tickets from them. The list is now read from Firestore as
   * the signed-in customer (see services/ticketReads.ts and the security model
   * in backend/firestore.rules), which is where tickets actually live.
   *
   * Kept as a thin delegation so existing callers keep working; it never
   * returns an empty success on failure.
   */
  async listTickets(expectedUid?: string): Promise<ApiResult<TicketReadRow[]>> {
    const firebaseUid = auth.currentUser?.uid ?? "";
    // Bind the read to the account the caller rendered for: during an
    // account switch the auth store can be ahead of Firebase Auth, and
    // querying with the previous uid would persist their tickets under
    // the new account's cache key. Fail closed (retryable) instead.
    if (expectedUid !== undefined && expectedUid !== firebaseUid) {
      return fail("TICKETS_LOAD_FAILED", "Sign in to see your support tickets.", true);
    }
    return fetchMyTickets(firebaseUid);
  },

  /**
   * REMOVED: submitTicket targeted `POST /v1/support/tickets`, which never
   * existed. The only real creation route is `POST /tickets/create`
   * (functions/src/index.ts), spoken by submitTicketToLiveBackend below, whose
   * schema requires branchId/description and takes evidence under
   * `attachments`. Nothing called this method, so it is deleted rather than
   * left as a trap that silently drops photos.
   */

  /**
   * Upload photo evidence to Firebase Storage and return download URLs.
   * Never resolves to base64 data-URLs. Gated before any Storage call:
   * signed-in only, images <= 5MB, at most 3 — so direct callers cannot
   * bypass the form/hook checks or stash non-image payloads as evidence.
   * JPEG/PNG/WebP evidence is converted to `.webp` before upload (see
   * prepareEvidenceUpload for the deterministic fallback/fail-closed policy).
   */
  async uploadEvidence(files: File[], ticketRef: string): Promise<ApiResult<string[]>> {
    if (files.length === 0) return ok([]);
    if (files.some(isHeicEvidenceFile)) {
      return fail("EVIDENCE_UPLOAD_FAILED", HEIC_EVIDENCE_ERROR_MESSAGE, false);
    }
    const uid = auth.currentUser?.uid ?? "";
    if (
      !uid ||
      files.length > 3 ||
      files.some(
        (f) =>
          typeof f.type !== "string" ||
          !f.type.startsWith("image/") ||
          // Storage rules deliberately exclude SVG (executable document
          // rendered in the partner console); reject it locally with the same
          // honest photo-upload error instead of a denied Storage upload.
          isSvgEvidenceFile(f) ||
          f.size > 5 * 1024 * 1024,
      )
    ) {
      return fail("EVIDENCE_UPLOAD_FAILED", "Photo upload failed. Please try again.", false);
    }
    // Convert/prepare ALL files before touching Storage so a conversion failure
    // cannot leave an unreferenced half-uploaded batch behind.
    const prepared: PreparedEvidence[] = [];
    try {
      for (const file of files.slice(0, 3)) {
        prepared.push(await prepareEvidenceUpload(file));
      }
    } catch {
      return fail(
        "EVIDENCE_UPLOAD_FAILED",
        "We couldn't prepare your photo for upload. Please try again.",
        true,
      );
    }
    try {
      const { getStorage, ref, uploadBytes, getDownloadURL } = await import("firebase/storage");
      const safeRef = ticketRef.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 48) || "pending";
      const storage = getStorage();
      const urls: string[] = [];
      for (const item of prepared) {
        const path = `support-evidence/${uid}/${safeRef}/${Date.now()}_${item.name}`;
        const snap = await uploadBytes(ref(storage, path), item.body, {
          contentType: item.contentType,
        });
        urls.push(await getDownloadURL(snap.ref));
      }
      return ok(urls);
    } catch {
      // Generic copy only: SDK errors can embed the uid/storage path (PII).
      return fail("EVIDENCE_UPLOAD_FAILED", "Photo upload failed. Please try again.", true);
    }
  },

  /**
   * ROUTE: POST /support/feedback (functions/src/index.ts) — LIVE.
   *
   * POST /v1/support/feedback never existed, and the old code fabricated an id
   * and createdAt locally so the customer saw a success that recorded nothing.
   * This posts the real contract (supportFeedbackSchema: rating 1..5 int,
   * optional comment <= 2000, optional orderId <= 128) with the same base URL
   * and auth/App Check header approach as submitTicketToLiveBackend, and only
   * reports success on a real 2xx.
   */
  async submitFeedback(
    input: FeedbackInput,
    options?: { idempotencyKey?: string },
  ): Promise<ApiResult<FeedbackRecord>> {
    if (!Number.isFinite(input.rating) || input.rating < 1 || input.rating > 5) {
      return fail("INVALID_RATING", "Please select a rating between 1 and 5.");
    }
    // Same intent = same rating/comment/order. A retry after a lost response
    // reuses the remembered key, so the server answers with the row it already
    // wrote instead of recording a second one.
    const signature = intentSignature([
      Math.round(input.rating),
      input.comment?.trim() ?? "",
      input.suggestion?.trim() ?? "",
      input.orderId ?? "",
    ]);
    const idempotencyKey = options?.idempotencyKey?.trim()
      ? options.idempotencyKey.trim()
      : supportWriteIdempotencyKey("feedback", signature);
    try {
      const headers = await liveCallHeaders();
      const res = await fetchWithTimeout(`${liveFunctionsBase()}/support/feedback`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({
          // The server requires an integer 1..5; a fractional score would be a
          // 400, so round the star rating the UI produced.
          rating: Math.round(input.rating),
          comment: input.comment?.trim() || undefined,
          orderId: input.orderId,
          // A suggestion is folded into the comment the server stores; the
          // route has no separate field, and dropping it silently would lose
          // what the customer typed.
          ...(input.suggestion?.trim()
            ? {
                comment: [input.comment?.trim(), input.suggestion.trim()]
                  .filter(Boolean)
                  .join("\n\n"),
              }
            : {}),
          // Retry key (optional server-side; an older backend strips it).
          idempotencyKey,
        }),
      });
      if (!res.ok) {
        // Status only: the response body may echo submitted comment PII.
        // The key is NOT forgotten: a 5xx/timeout may have committed, so the
        // retry must reuse it.
        return fail(
          "FEEDBACK_SUBMIT_FAILED",
          `Feedback was not recorded (HTTP ${res.status}).`,
          res.status >= 500,
        );
      }
      const data = (await res.json().catch(() => ({}))) as { id?: string };
      if (typeof data.id !== "string" || !data.id) {
        // A 2xx without an id means the server did not confirm a record; do not
        // claim the feedback was saved.
        return fail("FEEDBACK_SUBMIT_FAILED", "Feedback service returned no confirmation.", true);
      }
      // Confirmed: the next submission is a new intent and needs a new key.
      forgetSupportWriteIdempotencyKey("feedback", signature);
      return ok({
        id: data.id,
        createdAt: Date.now(),
        rating: Math.round(input.rating),
        comment: input.comment,
        suggestion: input.suggestion,
      });
    } catch (err) {
      if (err instanceof FunctionsBaseNotConfiguredError) {
        logger.warn("support.feedback_base_unconfigured");
        return fail(
          "SUPPORT_NOT_CONFIGURED",
          "Feedback isn't available on this build. Please contact support.",
          false,
        );
      }
      // Generic copy only: thrown errors may embed request/response PII.
      return fail("FEEDBACK_SUBMIT_FAILED", "Could not send feedback. Please try again.", true);
    }
  },

  /**
   * LIVE ticket creation against POST /tickets/create (Cloud Functions).
   * This is the real backend — the legacy submitTicket above targets the
   * never-landed /v1/support/* contract. Field contract mirrors
   * createTicketSchema server-side; failures are honest (no local ticket
   * fabrication — the caller keeps its own draft UX).
   */
  async submitTicketToLiveBackend(
    input: LiveTicketSubmitInput,
  ): Promise<
    ApiResult<{ id: string; ticketNumber?: string; status?: string; createdAt?: string | number }>
  > {
    // Same intent = same caller/order/branch/category/subject/description.
    // Attachments are EXCLUDED on purpose: evidence is re-uploaded to fresh
    // storage paths on every attempt, so a retry's URLs always differ while the
    // ticket it is retrying is the same one.
    const signature = intentSignature([
      input.customerName ?? "",
      input.customerPhone ?? "",
      input.orderId ?? "",
      input.branchId ?? "",
      input.category,
      input.priority ?? "",
      input.subject ?? "",
      input.description ?? "",
    ]);
    const idempotencyKey = input.idempotencyKey?.trim()
      ? input.idempotencyKey.trim()
      : supportWriteIdempotencyKey("ticket-create", signature);
    try {
      const headers = await liveCallHeaders();
      const res = await fetchWithTimeout(`${liveFunctionsBase()}/tickets/create`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({
          customerName: input.customerName,
          customerPhone: input.customerPhone,
          orderId: input.orderId,
          branchId: input.branchId,
          category: input.category,
          priority: input.priority,
          subject: input.subject,
          description: input.description,
          attachments: input.attachments ?? [],
          // Retry key (optional server-side; an older backend strips it).
          idempotencyKey,
        }),
      });
      if (!res.ok) {
        // 409 IDEMPOTENCY_CONFLICT: this key already raised a ticket whose
        // content DIFFERS (an edited draft). Answering success would pretend the
        // edit was saved; retrying forever repeats the refusal. Report it as a
        // non-retryable conflict so the operator checks the existing ticket.
        if (res.status === 409) {
          return fail(
            "TICKET_IDEMPOTENCY_CONFLICT",
            "A ticket from your earlier attempt already exists with different details. Check your ticket list before raising another.",
            false,
          );
        }
        // Status only: the response body may echo submitted phone/description PII.
        // The key is NOT forgotten: a timeout/5xx may have committed.
        return fail(
          "TICKET_SUBMIT_FAILED",
          `Ticket service refused the request (HTTP ${res.status}).`,
        );
      }
      const data = (await res.json()) as {
        id?: string;
        ticketNumber?: string;
        status?: string;
        createdAt?: string | number;
      };
      if (typeof data.id !== "string" || !data.id) {
        return fail("TICKET_SUBMIT_FAILED", "Ticket service returned no ticket id.");
      }
      // Confirmed: a new submission is a new intent and gets a new key.
      forgetSupportWriteIdempotencyKey("ticket-create", signature);
      return ok({
        id: data.id,
        ticketNumber: data.ticketNumber,
        status: data.status,
        createdAt: data.createdAt,
      });
    } catch (err) {
      if (err instanceof FunctionsBaseNotConfiguredError) {
        logger.warn("support.ticket_base_unconfigured");
        return fail(
          "SUPPORT_NOT_CONFIGURED",
          "Support isn't available on this build. Please contact support.",
          false,
        );
      }
      // Generic copy only: thrown errors may embed request/response PII.
      return fail("TICKET_SUBMIT_FAILED", "Could not reach support. Please try again.", true);
    }
  },

  /**
   * LIVE in-thread reply against POST /tickets/message (Cloud Functions).
   *
   * The route is `requireAuthWithStaffRegistryScope` + `ticketMessageSchema`:
   * a signed-in customer may message ONLY their own ticket (tickets.service.ts
   * binds identity to the verified caller), and an absent `visibility` means a
   * customer-visible reply stored on the ticket timeline. The body therefore
   * carries exactly `{ ticketId, text }` — never a `visibility` field, and
   * never a caller-chosen sender identity.
   *
   * Uses the same base URL and auth/App Check headers as
   * submitTicketToLiveBackend, and reports failure honestly (status only, no
   * server body: it may echo ticket text PII).
   */
  async replyToTicket(input: LiveTicketReplyInput): Promise<ApiResult<LiveTicketReply>> {
    const ticketId = input.ticketId?.trim();
    const text = input.text?.trim();
    if (!ticketId) {
      return fail(
        "TICKET_MESSAGE_FAILED",
        "We couldn't find that ticket. Please refresh and try again.",
      );
    }
    if (!text) return fail("TICKET_MESSAGE_EMPTY", "Please write a reply before sending.");
    if (text.length > 2000) {
      return fail("TICKET_MESSAGE_TOO_LONG", "Replies are limited to 2000 characters.");
    }
    // Same ticket + same text = the same reply. A retry after a lost response
    // reuses the key, so the server finds the stored message instead of
    // appending (and push-notifying) a duplicate.
    const signature = intentSignature([ticketId, text]);
    const idempotencyKey = input.idempotencyKey?.trim()
      ? input.idempotencyKey.trim()
      : supportWriteIdempotencyKey("ticket-reply", signature);
    try {
      const headers = await liveCallHeaders();
      const res = await fetchWithTimeout(`${liveFunctionsBase()}/tickets/message`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        // Only the message text (+ retry key): identity comes from the verified
        // token and visibility from the server default ("customer").
        body: JSON.stringify({ ticketId, text, idempotencyKey }),
      });
      if (!res.ok) {
        // Status only: the response body may echo submitted message text.
        return fail(
          "TICKET_MESSAGE_FAILED",
          `Reply was not sent (HTTP ${res.status}).`,
          res.status >= 500 || res.status === 429,
        );
      }
      const data = (await res.json().catch(() => ({}))) as {
        id?: unknown;
        message?: unknown;
        actorName?: unknown;
        timestamp?: unknown;
      };
      // A 2xx WITHOUT a stored server message id proves nothing: an intercepting
      // proxy or a backend regression can answer 200 with an empty/HTML body. The
      // old code fabricated `msg_local_*`, reported success, cleared the draft
      // and FORGOT the retry key - so the reply simply vanished on the next
      // refresh, and if it HAD committed a re-typed retry duplicated it. Require
      // the id (as ticket-create and feedback already do), keep the key so a
      // retry replays the same intent, and report the uncertainty honestly.
      const serverId = typeof data.id === "string" ? data.id.trim() : "";
      if (!serverId) {
        return fail(
          "TICKET_MESSAGE_UNCONFIRMED",
          "Your reply may not have been sent. Check the thread before sending it again.",
          true,
        );
      }
      // Confirmed: the same text sent again later is a NEW reply.
      forgetSupportWriteIdempotencyKey("ticket-reply", signature);
      const atMs = typeof data.timestamp === "string" ? Date.parse(data.timestamp) : NaN;
      return ok({
        id: serverId,
        authorName:
          typeof data.actorName === "string" && data.actorName.trim()
            ? data.actorName.trim()
            : "You",
        authorRole: "customer",
        text: typeof data.message === "string" && data.message.trim() ? data.message.trim() : text,
        at: Number.isFinite(atMs) ? new Date(atMs).toISOString() : new Date().toISOString(),
      });
    } catch (err) {
      if (err instanceof FunctionsBaseNotConfiguredError) {
        logger.warn("support.ticket_message_base_unconfigured");
        return fail(
          "SUPPORT_NOT_CONFIGURED",
          "Support isn't available on this build. Please contact support.",
          false,
        );
      }
      // Generic copy only: thrown errors may embed request/response PII.
      return fail("TICKET_MESSAGE_FAILED", "Could not send your reply. Please try again.", true);
    }
  },
};

export const supportService = {
  ...supportServiceImpl,
  submitFeedback: (input: FeedbackInput, options?: { idempotencyKey?: string }) =>
    dedupeSupportWrite(`${supportWriteScope()}:feedback:${JSON.stringify(input)}`, () =>
      supportServiceImpl.submitFeedback(input, options),
    ),
  submitTicketToLiveBackend: (input: LiveTicketSubmitInput) =>
    dedupeSupportWrite(`${supportWriteScope()}:ticket-create:${JSON.stringify(input)}`, () =>
      supportServiceImpl.submitTicketToLiveBackend(input),
    ),
  replyToTicket: (input: LiveTicketReplyInput) =>
    dedupeSupportWrite(
      `${supportWriteScope()}:ticket-reply:${input.ticketId?.trim() ?? ""}:${input.text?.trim() ?? ""}`,
      () => supportServiceImpl.replyToTicket(input),
    ),
};
