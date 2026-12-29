import { fail, ok, type ApiResult } from "@/core/network/http";
import { fetchWithTimeout } from "@/core/network/fetchWithTimeout";
import { auth } from "@/core/config/firebase";
import { FunctionsBaseNotConfiguredError, functionsApiRoot } from "@/core/config/functionsBase";
import {
  normalizeNotificationCategory,
  type AppNotification,
} from "@/features/notifications/state/notificationsStore";
import {
  NOTIFICATION_CENTRE_PATH,
  resolveInboxTarget,
} from "@/features/notifications/utils/notificationRouting";
import {
  NOTIFICATION_PREFERENCE_DEFAULTS,
  type NotificationPreferences,
} from "@/features/settings/models";
import { getPlatform } from "@/shared/platform/platform";
import { getCachedDeviceToken } from "@/shared/platform/pushNotifications";
import { logger } from "@/core/logging/logger";
import type { DocumentData, QueryDocumentSnapshot } from "firebase/firestore";

async function getIdToken(): Promise<string | null> {
  try {
    return (await auth.currentUser?.getIdToken()) ?? null;
  } catch {
    return null;
  }
}

async function buildServerAuthHeaders(
  idToken: string,
  contentTypeJson = false,
): Promise<Record<string, string>> {
  let appCheckToken: string | null = null;
  try {
    const { getAppCheckToken } = await import("@/core/config/firebase");
    appCheckToken = (await getAppCheckToken()) ?? null;
  } catch {
    // App Check unconfigured/uninitialized: send bearer-only rather than
    // failing device linking or preference sync (monitor-mode contract).
  }
  return {
    ...(contentTypeJson ? { "Content-Type": "application/json" } : {}),
    Authorization: `Bearer ${idToken}`,
    ...(appCheckToken ? { "X-Firebase-AppCheck": appCheckToken } : {}),
  };
}

/**
 * Base URL for the server-owned notification routes (register/unregister/prefs).
 * Resolved through `functionsApiRoot()` so a deployment that only set
 * `VITE_PAYMENTS_API_BASE_URL` keeps working and an unconfigured build throws
 * `FunctionsBaseNotConfiguredError` instead of naming the production project.
 * A throw is not cached.
 */
let cachedApiBase: string | null = null;

async function resolveApiBase(): Promise<string> {
  if (cachedApiBase) return cachedApiBase;
  const { appConfig } = await import("@/core/config/env");
  cachedApiBase = functionsApiRoot(appConfig.integrations.paymentsApiBaseUrl);
  return cachedApiBase;
}

export type DeviceUnlinkOutcome = "ok" | "failed";

export type NotificationPreferencesSyncResult =
  | {
      status: "synced";
      /** False when the canonical read says this installation has never saved. */
      exists: boolean;
      version: number;
      prefs: NotificationPreferences;
      replicated: boolean;
      stale: boolean;
    }
  | {
      status: "conflict";
      /** Null when the backend's 409 envelope omitted it and the canonical
       * read could not recover it. Callers must NOT coerce this to 0. */
      currentVersion: number | null;
      currentPrefs: NotificationPreferences | null;
      code: string | null;
    }
  | { status: "unauthorized" }
  | { status: "forbidden" }
  | { status: "retryable"; code: "offline" | "server" }
  | {
      status: "failed";
      /**
       * `not_configured` is the build-fault code: the app has no Functions base
       * at all, so no retry can succeed and nothing was sent anywhere.
       */
      code: "not_found" | "bad_request" | "invalid_response" | "not_configured";
    };

export interface NotificationPreferencesSyncInput {
  installationId: string;
  prefs: NotificationPreferences;
  expectedVersion: number;
  mutationId: string;
}

function parseNotificationPreferences(value: unknown): NotificationPreferences | null {
  if (!value || typeof value !== "object") return null;
  const source = value as Record<string, unknown>;
  const orderUpdates =
    typeof source.orderUpdates === "boolean"
      ? source.orderUpdates
      : typeof source.orders === "boolean"
        ? source.orders
        : null;
  if (
    typeof source.offers !== "boolean" ||
    typeof source.announcements !== "boolean" ||
    typeof source.supportReplies !== "boolean" ||
    orderUpdates === null
  ) {
    return null;
  }
  return {
    offers: source.offers,
    orderUpdates,
    announcements: source.announcements,
    supportReplies: source.supportReplies,
  };
}

async function readJson(response: Response): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await response.json();
    return body && typeof body === "object" ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function prefsFromBody(body: Record<string, unknown> | null): NotificationPreferences | null {
  return parseNotificationPreferences(body?.notificationPrefs ?? body?.prefs);
}

/**
 * Parses the 409 envelope. The landed backend currently sends only
 * `{error, code}`; it is being amended to include `currentVersion` and
 * `currentPrefs`. A missing version is represented as `null` and must never be
 * coerced to 0 — that would rebase a CAS write onto a non-existent version and
 * loop forever.
 */
function parseConflictBody(body: Record<string, unknown> | null): {
  currentVersion: number | null;
  currentPrefs: NotificationPreferences | null;
  code: string | null;
} {
  return {
    currentVersion:
      typeof body?.currentVersion === "number" && Number.isInteger(body.currentVersion)
        ? body.currentVersion
        : null,
    currentPrefs: parseNotificationPreferences(body?.currentPrefs),
    code: typeof body?.code === "string" ? body.code : null,
  };
}

/**
 * Canonical read. Backend path (authoritative): GET
 * /notifications/preferences?installationId=... -> { notificationPrefs, version }.
 * A 404 is a route/build mismatch, not "no record": it is surfaced as a
 * terminal failure so the UI cannot fake a saved state forever.
 */
export async function getNotificationPreferences(
  installationId: string,
): Promise<NotificationPreferencesSyncResult> {
  const idToken = await getIdToken();
  if (!idToken) return { status: "unauthorized" };
  const path = `/notifications/preferences?installationId=${encodeURIComponent(installationId)}`;
  try {
    const base = await resolveApiBase();
    const response = await fetchWithTimeout(`${base}${path}`, {
      method: "GET",
      headers: await buildServerAuthHeaders(idToken),
    });
    if (response.status === 401) return { status: "unauthorized" };
    if (response.status === 403) return { status: "forbidden" };
    if (response.status === 404) {
      logger.warn("notifications.preferencesReadRouteMissing", {
        method: "GET",
        path: "/notifications/preferences",
        status: 404,
      });
      return { status: "failed", code: "not_found" };
    }
    if (response.status === 409) {
      const body = await readJson(response);
      return { status: "conflict", ...parseConflictBody(body) };
    }
    if (response.status === 400) {
      logger.warn("notifications.preferencesReadRejected", {
        method: "GET",
        path: "/notifications/preferences",
        status: 400,
      });
      return { status: "failed", code: "bad_request" };
    }
    if (!response.ok) {
      if (response.status >= 500) {
        logger.warn("notifications.preferencesReadFailed", { status: response.status });
        return { status: "retryable", code: "server" };
      }
      logger.warn("notifications.preferencesReadRejected", {
        method: "GET",
        path: "/notifications/preferences",
        status: response.status,
      });
      return { status: "failed", code: "bad_request" };
    }
    const body = await readJson(response);
    const exists = body?.exists !== false;
    const prefs = prefsFromBody(body) ?? (exists ? null : { ...NOTIFICATION_PREFERENCE_DEFAULTS });
    if (!prefs || typeof body?.version !== "number") {
      logger.warn("notifications.preferencesReadInvalidResponse");
      return { status: "failed", code: "invalid_response" };
    }
    return {
      status: "synced",
      exists,
      version: body.version,
      prefs,
      replicated: body.replicated === true,
      stale: body.stale === true,
    };
  } catch (err: unknown) {
    if (err instanceof FunctionsBaseNotConfiguredError) {
      logger.warn("notifications.preferencesReadBaseUnconfigured");
      return { status: "failed", code: "not_configured" };
    }
    logger.warn("notifications.preferencesReadError", {
      message: err instanceof Error ? err.message : String(err),
    });
    return { status: "retryable", code: "offline" };
  }
}

/**
 * CAS save of the device preferences. Backend path (authoritative): POST
 * /notifications/preferences with `{installationId, notificationPrefs,
 * expectedVersion, mutationId?}` and a strict body (no uid/category/prefs
 * alias). `expectedVersion: 0` creates at v1; a mismatch is a 409.
 */
export async function updateNotificationPreferences(
  input: NotificationPreferencesSyncInput,
): Promise<NotificationPreferencesSyncResult> {
  const idToken = await getIdToken();
  if (!idToken) return { status: "unauthorized" };
  const path = "/notifications/preferences";
  try {
    const base = await resolveApiBase();
    const response = await fetchWithTimeout(`${base}${path}`, {
      method: "POST",
      headers: await buildServerAuthHeaders(idToken, true),
      body: JSON.stringify({
        installationId: input.installationId,
        notificationPrefs: input.prefs,
        expectedVersion: input.expectedVersion,
        mutationId: input.mutationId,
      }),
    });
    if (response.status === 401) return { status: "unauthorized" };
    if (response.status === 403) return { status: "forbidden" };
    if (response.status === 404) {
      logger.warn("notifications.preferencesWriteRouteMissing", {
        method: "POST",
        path,
        status: 404,
      });
      return { status: "failed", code: "not_found" };
    }
    if (response.status === 400) {
      logger.warn("notifications.preferencesWriteRejected", {
        method: "POST",
        path,
        status: 400,
      });
      return { status: "failed", code: "bad_request" };
    }
    if (response.status === 409) {
      const body = await readJson(response);
      const conflict = parseConflictBody(body);
      if (conflict.currentVersion === null) {
        // Current backend drops the version. Recover it through the canonical
        // read (once the backend GET lands) instead of inventing version 0.
        const canonical = await getNotificationPreferences(input.installationId);
        if (canonical.status === "synced") {
          return {
            status: "conflict",
            currentVersion: canonical.version,
            currentPrefs: canonical.prefs,
            code: conflict.code,
          };
        }
      }
      logger.warn("notifications.preferencesConflict", {
        code: conflict.code,
        hasCurrentVersion: conflict.currentVersion !== null,
        hasCurrentPrefs: conflict.currentPrefs !== null,
      });
      return { status: "conflict", ...conflict };
    }
    if (!response.ok) {
      if (response.status >= 500) {
        logger.warn("notifications.preferencesWriteFailed", { status: response.status });
        return { status: "retryable", code: "server" };
      }
      logger.warn("notifications.preferencesWriteRejected", {
        method: "POST",
        path,
        status: response.status,
      });
      return { status: "failed", code: "bad_request" };
    }
    const body = await readJson(response);
    const prefs = prefsFromBody(body);
    if (!prefs || typeof body?.version !== "number") {
      logger.warn("notifications.preferencesWriteInvalidResponse");
      return { status: "failed", code: "invalid_response" };
    }
    return {
      status: "synced",
      // A write response means a server record exists; `exists` is advisory.
      exists: body?.exists !== false,
      version: body.version,
      prefs,
      replicated: body.replicated === true,
      stale: body.stale === true,
    };
  } catch (err: unknown) {
    if (err instanceof FunctionsBaseNotConfiguredError) {
      logger.warn("notifications.preferencesWriteBaseUnconfigured");
      return { status: "failed", code: "not_configured" };
    }
    logger.warn("notifications.preferencesWriteError", {
      message: err instanceof Error ? err.message : String(err),
    });
    return { status: "retryable", code: "offline" };
  }
}

/**
 * Firestore caps a write batch at 500 writes. Stay safely under that cap:
 * page size for the mark-all-read scan and max updates per batch commit.
 */
const MARK_ALL_READ_PAGE_SIZE = 400;

export const notificationsService = {
  /**
   * C11 (session 20261129): the tray reads the owner's real inbox.
   *
   * The server persists every push to `users/{uid}/notifications`
   * (`fcmClient.persistInbox`), and `firestore.rules` grants the owner read on
   * that subcollection. This method used to answer `ok([])` after a 120 ms
   * delay, so the screen said "no notifications" while the documents existed.
   * A read failure is now reported (retryable) instead of rendering as empty.
   */
  async list(): Promise<ApiResult<AppNotification[]>> {
    try {
      const uid = auth.currentUser?.uid;
      if (!uid) return ok([]);
      const { db } = await import("@/core/config/firebase");
      const { collection, getDocs, limit, orderBy, query } = await import("firebase/firestore");
      const snap = await getDocs(
        query(
          collection(db, "users", uid, "notifications"),
          orderBy("createdAt", "desc"),
          limit(50),
        ),
      );
      const items = snap.docs.map((d) => {
        const data = d.data() as Record<string, unknown>;
        const createdAt = data.createdAt as { toMillis?: () => number } | number | undefined;
        return {
          id: d.id,
          category: normalizeNotificationCategory(data.purpose ?? data.type ?? data.category),
          title: typeof data.title === "string" ? data.title : "",
          body:
            typeof data.message === "string"
              ? data.message
              : typeof data.body === "string"
                ? data.body
                : "",
          createdAt:
            typeof createdAt === "number" ? createdAt : (createdAt?.toMillis?.() ?? Date.now()),
          read: data.read === true,
          // The server inbox doc carries purpose+targetId and NEVER a
          // deeplink, so copying `data.deeplink` made every order/support
          // row a dead tap (the tray navigates only via a stored deeplink).
          // Derive it the same way push-tap resolution does; rows with no
          // concrete target keep any legacy deeplink they already carry.
          ...(() => {
            const derived = resolveInboxTarget(
              typeof data.purpose === "string" ? data.purpose : null,
              typeof data.targetId === "string" ? data.targetId : null,
            );
            if (derived !== NOTIFICATION_CENTRE_PATH) return { deeplink: derived };
            return typeof data.deeplink === "string" ? { deeplink: data.deeplink } : {};
          })(),
          ...(typeof data.ctaLabel === "string" ? { ctaLabel: data.ctaLabel } : {}),
        } satisfies AppNotification;
      });
      return ok(items);
    } catch (err: unknown) {
      logger.warn("notifications.listFailed", {
        message: err instanceof Error ? err.message : String(err),
      });
      return fail("NOTIFICATIONS_UNAVAILABLE", "Could not load your notifications.", true);
    }
  },

  /**
   * Badge-clear binding (MOP-S2, B5-S1 follow-up 4 core half).
   *
   * Landed contract in this tree: there is NO HTTP notifications route —
   * the backend Cloud Functions v2 app mounts no /v1 prefix and no
   * mark-read route (markReadSchema is unused on the server), so the old
   * `PATCH /v1/notifications/:id/read` was a guaranteed 404 on every tap.
   * The in-app source of truth is Firestore `users/{uid}/notifications`
   * (firestore.rules allows the owner `update` with
   * affectedKeys().hasOnly(['read','readAt','updatedAt'])).
   *
   * A Firestore write failure is reported as `fail(...)` (retryable), NOT
   * resolved ok: the repository only mutates local state on success, so an
   * ok-on-failure return cleared the badge while nothing was marked read.
   * Never throws; a signed-out call remains a no-op ok (nothing to write).
   */
  async markRead(id: string): Promise<ApiResult<{ id: string }>> {
    const uid = auth.currentUser?.uid;
    if (!uid) return ok({ id });
    try {
      const { db } = await import("@/core/config/firebase");
      const { doc, updateDoc, serverTimestamp } = await import("firebase/firestore");
      await updateDoc(doc(db, "users", uid, "notifications", id), {
        read: true,
        updatedAt: serverTimestamp(),
      });
      return ok({ id });
    } catch (err: unknown) {
      logger.warn("notifications.markReadFailed", {
        id,
        message: err instanceof Error ? err.message : String(err),
      });
      return fail(
        "NOTIFICATION_MARK_READ_FAILED",
        "Could not mark that notification as read.",
        true,
      );
    }
  },

  async markAllRead(): Promise<ApiResult<null>> {
    const uid = auth.currentUser?.uid;
    if (!uid) return ok(null);
    try {
      const { db } = await import("@/core/config/firebase");
      const firestore = await import("firebase/firestore");
      const { collection, getDocs, writeBatch, serverTimestamp } = firestore;
      // Optional pagination helpers, read defensively: a firestore module
      // (or test double) without them throws on access instead of returning
      // undefined, and the fallback below still chunks correctly.
      const readOptionalExport = (load: () => unknown): unknown => {
        try {
          return load();
        } catch {
          return undefined;
        }
      };
      const queryFn = readOptionalExport(() => firestore.query) as
        typeof firestore.query | undefined;
      const limitFn = readOptionalExport(() => firestore.limit) as
        typeof firestore.limit | undefined;
      const startAfterFn = readOptionalExport(() => firestore.startAfter) as
        typeof firestore.startAfter | undefined;
      const notificationsCollection = collection(db, "users", uid, "notifications");

      // Docs already handled in this call. Guards against a page source that
      // repeats a page (cursor-less mocks) looping or double-writing.
      const seenDocKeys = new Set<string>();
      const writeUnreadDocs = async (
        docs: ReadonlyArray<QueryDocumentSnapshot<DocumentData>>,
      ): Promise<void> => {
        const unreadRefs: QueryDocumentSnapshot<DocumentData>["ref"][] = [];
        for (const d of docs) {
          const docKey =
            typeof d.id === "string" && d.id.length > 0 ? `id:${d.id}` : `ref:${String(d.ref)}`;
          if (seenDocKeys.has(docKey)) continue;
          seenDocKeys.add(docKey);
          if (d.data()?.read !== true) unreadRefs.push(d.ref);
        }
        // Chunk at <=400 (Firestore batch cap is 500) and commit sequentially:
        // one oversized batch would fail atomically and mark nothing read.
        for (let offset = 0; offset < unreadRefs.length; offset += MARK_ALL_READ_PAGE_SIZE) {
          const batch = writeBatch(db);
          for (const ref of unreadRefs.slice(offset, offset + MARK_ALL_READ_PAGE_SIZE)) {
            batch.update(ref, { read: true, updatedAt: serverTimestamp() });
          }
          await batch.commit();
        }
      };

      const canPaginate =
        typeof queryFn === "function" &&
        typeof limitFn === "function" &&
        typeof startAfterFn === "function";

      if (canPaginate) {
        // Paginate the scan (unbounded getDocs does not scale and a single
        // returned page must never be treated as the whole inbox). The
        // implicit __name__ ordering makes startAfter(snapshot) stable.
        let lastDoc: QueryDocumentSnapshot<DocumentData> | undefined;
        for (;;) {
          const pageQuery = lastDoc
            ? queryFn!(
                notificationsCollection,
                startAfterFn!(lastDoc),
                limitFn!(MARK_ALL_READ_PAGE_SIZE),
              )
            : queryFn!(notificationsCollection, limitFn!(MARK_ALL_READ_PAGE_SIZE));
          const snap = await getDocs(pageQuery);
          if (snap.docs.length === 0) break;
          await writeUnreadDocs(snap.docs);
          // Only a full page can have a successor; a short page is the last
          // one. (A page longer than the limit means the source ignored it
          // and already returned everything, chunked above.)
          if (snap.docs.length !== MARK_ALL_READ_PAGE_SIZE) break;
          const nextLastDoc = snap.docs[snap.docs.length - 1];
          if (!nextLastDoc || nextLastDoc === lastDoc) break;
          lastDoc = nextLastDoc;
        }
      } else {
        const snap = await getDocs(notificationsCollection);
        await writeUnreadDocs(snap.docs);
      }
      return ok(null);
    } catch (err: unknown) {
      // Real write/read failure: report it so the caller keeps local state
      // (and the badge) untouched instead of clearing it over a failed write.
      // Earlier chunks may already have committed; a refresh reconciles.
      logger.warn("notifications.markAllReadFailed", {
        message: err instanceof Error ? err.message : String(err),
      });
      return fail(
        "NOTIFICATION_MARK_READ_FAILED",
        "Could not mark your notifications as read.",
        true,
      );
    }
  },

  /**
   * C11: deletes the inbox document it claims to delete.
   *
   * The old body waited 80 ms and returned `ok({id})` without touching
   * Firestore, so "delete" cleared only the local row and the document came
   * back on the next refresh. A failed delete now reports failure (retryable)
   * so the row is not silently resurrected.
   */
  async remove(id: string): Promise<ApiResult<{ id: string }>> {
    try {
      const uid = auth.currentUser?.uid;
      if (!uid) return ok({ id });
      const { db } = await import("@/core/config/firebase");
      const { deleteDoc, doc } = await import("firebase/firestore");
      await deleteDoc(doc(db, "users", uid, "notifications", id));
      return ok({ id });
    } catch (err: unknown) {
      logger.warn("notifications.removeFailed", {
        id,
        message: err instanceof Error ? err.message : String(err),
      });
      return fail("NOTIFICATION_DELETE_FAILED", "Could not delete that notification.", true);
    }
  },

  getPreferences: getNotificationPreferences,
  updatePreferences: updateNotificationPreferences,

  /**
   * Registers a native device token via the server-owned
   * POST /notifications/registerToken endpoint (requireAuth, 200
   * `{success:true}` / 409 refuse / 400 / 500).
   *
   * Direct client writes to `device_tokens/{token}` are denied by
   * firestore.rules (server-owned) — the old setDoc silently failed and
   * push never registered.
   *
   * A failure is REPORTED (`fail(...)`), never dressed up as success: the
   * old `ok(null)` meant a broken registration looked healthy forever. It is
   * still non-throwing and warn-level, and callers keep it off the critical
   * path (login/checkout must never block on push): the token is re-registered
   * on the next app start by pushNotifications' boot/setup paths.
   */
  async registerDeviceToken(token: string): Promise<ApiResult<null>> {
    try {
      const idToken = await getIdToken();
      if (!idToken) {
        logger.warn("notifications.registerDeviceTokenNoAuth");
        return fail(
          "TOKEN_REGISTRATION_FAILED",
          "Not signed in — the device token could not be registered yet.",
          true,
        );
      }
      const base = await resolveApiBase();
      // Same installation id the preferences sync uses, so the server can
      // match this token to its device_prefs at send time. Dynamic import:
      // notificationPrefsStore imports this service, so a static import
      // would create a cycle (same pattern as the firebase/env imports above).
      const { getInstallationId } =
        await import("@/features/settings/state/notificationPrefsStore");
      const res = await fetchWithTimeout(`${base}/notifications/registerToken`, {
        method: "POST",
        headers: await buildServerAuthHeaders(idToken, true),
        body: JSON.stringify({
          token,
          platform: getPlatform(),
          installationId: getInstallationId(),
        }),
      });
      if (!res.ok) {
        throw new Error(`registerToken HTTP ${res.status}`);
      }

      logger.info("notifications.tokenRegistered", { tokenLength: token.length });
      return ok(null);
    } catch (err: any) {
      // A build with no Functions base is a configuration fault, not a flaky
      // network: report it non-retryable and never pretend a retry can fix it.
      if (err instanceof FunctionsBaseNotConfiguredError) {
        logger.warn("notifications.registerDeviceTokenBaseUnconfigured");
        return fail(
          "NOTIFICATIONS_NOT_CONFIGURED",
          "Push registration isn't available on this build. Please contact support.",
          false,
        );
      }
      logger.warn("notifications.registerDeviceTokenError", {
        tokenLength: typeof token === "string" ? token.length : 0,
        message: err?.message || String(err),
      });
      return fail(
        "TOKEN_REGISTRATION_FAILED",
        "Push registration failed — it will be retried on the next app start.",
        true,
      );
    }
  },

  /**
   * Associates the current device token with an authenticated user ID.
   * Delegates to the server-owned registerToken endpoint (which links both
   * the token doc and the user's `fcmTokens` array via Admin SDK). The old
   * direct device_tokens/users writes are gone: firestore.rules denies all
   * client writes there, so they failed on every login while looking linked.
   */
  async linkUserToDeviceToken(_userId: string): Promise<ApiResult<null>> {
    const token = getCachedDeviceToken();
    if (!token) return ok(null);
    return this.registerDeviceToken(token);
  },

  /**
   * Unlinks the user ID from the device token on logout. Takes the uid
   * explicitly — by logout time the auth session may already be gone.
   *
   * Returns `"failed"` for every non-2xx/exception so authStore can persist
   * the bounded retry entry (contract F3/B2). `tokenOverride` is the
   * retry-only secure copy; normal logout uses the operational cache.
   */
  async unlinkUserFromDeviceToken(
    userId?: string,
    tokenOverride?: string,
  ): Promise<DeviceUnlinkOutcome> {
    const token = tokenOverride ?? getCachedDeviceToken();
    if (!token) return "ok";

    // Never send an unlink under another account's JWT: if the session has
    // already switched to a different uid, the server's ownership gate
    // rejects the detach as "foreign" yet still answers 200 — reporting
    // "ok" here would lose the pending-retry and leave the token bound to
    // the account that logged out. Fail so the caller keeps the retry
    // entry for a same-uid replay.
    const authUid = auth.currentUser?.uid;
    if (userId && authUid && authUid !== userId) {
      logger.warn("notifications.unregisterTokenUidMismatch");
      return "failed";
    }

    try {
      const idToken = await getIdToken();
      if (!idToken) {
        logger.warn("notifications.unregisterTokenNoAuth");
        return "failed";
      }
      const base = await resolveApiBase();
      const res = await fetchWithTimeout(`${base}/notifications/unregisterToken`, {
        method: "POST",
        headers: await buildServerAuthHeaders(idToken, true),
        body: JSON.stringify({ token }),
      });
      if (!res.ok) {
        logger.warn("notifications.unregisterTokenFailed", { status: res.status });
      } else {
        logger.info("notifications.userUnlinkedFromToken");
        return "ok";
      }
    } catch (err: any) {
      logger.warn("notifications.unregisterTokenError", err);
    }

    // Best-effort fallback: drop the token from the user's own fan-out list
    // (owner writes to users/{uid} are rules-allowed). The device_tokens doc
    // itself is server-owned — no direct write is attempted anymore. This
    // partial scrub is NOT a successful unlink, so the caller still keeps a
    // retry entry.
    try {
      if (userId) {
        const { db } = await import("@/core/config/firebase");
        const { doc, updateDoc, arrayRemove, serverTimestamp } = await import("firebase/firestore");
        await updateDoc(doc(db, "users", userId), {
          fcmTokens: arrayRemove(token),
          updatedAt: serverTimestamp(),
        });
      }
    } catch (inner: any) {
      logger.warn("notifications.unlinkFcmTokensError", inner);
    }
    return "failed";
  },
};

// Kept as a named export for the notification index barrel.
export type { NotificationPreferences };
