import { Capacitor } from "@capacitor/core";
import { initializeApp } from "firebase/app";
import {
  browserLocalPersistence,
  browserSessionPersistence,
  getAuth,
  indexedDBLocalPersistence,
  initializeAuth,
} from "firebase/auth";
import {
  getFirestore,
  initializeFirestore,
  memoryLocalCache,
  persistentLocalCache,
  persistentMultipleTabManager,
  type FirestoreSettings,
} from "firebase/firestore";
import {
  buildFirestoreSettings,
  resolveFirestoreCacheKind,
  type FirestoreCacheKind,
} from "./firestoreCache";

const requiredFirebaseKeys = [
  "VITE_FIREBASE_API_KEY",
  "VITE_FIREBASE_AUTH_DOMAIN",
  "VITE_FIREBASE_PROJECT_ID",
  "VITE_FIREBASE_STORAGE_BUCKET",
  "VITE_FIREBASE_MESSAGING_SENDER_ID",
  "VITE_FIREBASE_APP_ID",
] as const;

const missingFirebaseKeys = requiredFirebaseKeys.filter((key) => !import.meta.env[key]);

/**
 * True when every Firebase env key is present. Exported for boot diagnostics;
 * this module throws below when it is false, so no call site can ever observe
 * a Firebase instance built from incomplete configuration.
 */
export const isFirebaseConfigured = missingFirebaseKeys.length === 0;

/**
 * Thrown at module load when any required VITE_FIREBASE_* key is absent.
 * Typed so boot diagnostics (mobile-entry.tsx ConfigErrorScreen) can identify
 * the misconfiguration precisely while `missingKeys` names exactly which
 * variables must be set.
 */
export class FirebaseConfigMissingKeysError extends Error {
  readonly missingKeys: readonly string[];

  constructor(missingKeys: readonly string[]) {
    super(
      `[Firebase] Missing required environment variables: ${missingKeys.join(", ")}. ` +
        `Set these before initializing Firebase (see .env.example for the full list).`,
    );
    this.name = "FirebaseConfigMissingKeysError";
    this.missingKeys = missingKeys;
  }
}

if (!isFirebaseConfigured) {
  // Fail fast in every environment — there is no safe placeholder credential.
  // A production build must never boot against a fake project, and a dev boot
  // with fake keys would only move the failure to an opaque use-time error
  // (getAuth rejects a missing api key). mobile-entry.tsx catches this typed
  // FirebaseConfigMissingKeysError and renders ConfigErrorScreen with the
  // message instead of a blank page, and naming the missing keys makes the
  // misconfiguration actionable.
  throw new FirebaseConfigMissingKeysError(missingFirebaseKeys);
}

const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId: import.meta.env.VITE_FIREBASE_APP_ID,
  measurementId: import.meta.env.VITE_FIREBASE_MEASUREMENT_ID,
};

const app = initializeApp(firebaseConfig);
// getAuth() installs the browser popup/redirect resolver, and Auth's start-up
// then waits on an authDomain iframe that never answers inside the iOS
// WKWebView (capacitor://): onAuthStateChanged never fired and the app sat on
// its spinner. Phone sign-in needs no resolver, so native shells drop it and
// keep the persistence order getAuth() uses, which preserves existing sessions.
const auth = Capacitor.isNativePlatform()
  ? initializeAuth(app, {
      persistence: [indexedDBLocalPersistence, browserLocalPersistence, browserSessionPersistence],
    })
  : getAuth(app);
/**
 * CUS-06: order reads/updates still carry optional leaves. Keep the SDK's
 * undefined-key compatibility for those paths; order creation itself is now
 * server-only and never relies on a client Firestore write.
 *
 * Offline persistence: IndexedDB-backed persistent cache where the platform
 * offers it (browsers/WebViews), memory cache elsewhere (Node/jsdom tests,
 * IDB-locked WebViews). See firestoreCache.ts for the cache-kind decision. The
 * shared-device sign-out residual is handled: `clearPersistentFirestoreCache`
 * below terminates the client and clears the IndexedDB cache on every
 * identity exit (sign-out, session expiry, account deletion) and on an
 * error-boundary reset, and those callers reload the page because the
 * terminated `db` is unusable.
 * Factories are typeof-guarded so partial `firebase/firestore` test doubles
 * that omit these exports degrade to SDK defaults instead of throwing.
 */
const hasIndexedDB = typeof indexedDB !== "undefined";
export const firestoreCacheKind: FirestoreCacheKind = resolveFirestoreCacheKind(hasIndexedDB);
export const firestoreSettings: FirestoreSettings = buildFirestoreSettings({
  hasIndexedDB,
  persistentCache: () =>
    typeof persistentLocalCache === "function"
      ? persistentLocalCache({
          ...(typeof persistentMultipleTabManager === "function"
            ? { tabManager: persistentMultipleTabManager() }
            : {}),
        })
      : undefined,
  memoryCache: () => (typeof memoryLocalCache === "function" ? memoryLocalCache() : undefined),
}).settings;

// `initializeFirestore` throws if a Firestore instance was already created for
// this app with different options — which happens when this module is
// re-evaluated (HMR, `vi.resetModules`, or a second bundle chunk) while the
// shared Firebase registry survives. Reuse the existing instance instead of
// crashing boot; settings still apply on the first (real app) initialization.
let db: ReturnType<typeof initializeFirestore>;
try {
  db = initializeFirestore(app, firestoreSettings);
} catch (err: any) {
  if (String(err?.message || err).includes("already been called")) {
    db = getFirestore(app);
  } else {
    throw err;
  }
}

export { app, auth, db };

export interface PersistentFirestoreCacheClearResult {
  /** IndexedDB persistent cache was successfully cleared. */
  cleared: boolean;
  /**
   * `terminate(db)` succeeded, so the module-level `db` instance is DEAD and
   * cannot serve another read — callers must reload a fresh JS context even
   * when `cleared` is false.
   */
  terminated: boolean;
}

let persistentFirestoreCacheClear: Promise<PersistentFirestoreCacheClearResult> | null = null;

/**
 * Terminate the Firestore client and clear the IndexedDB persistent cache.
 *
 * Firebase requires `terminate(db)` before `clearIndexedDbPersistence(db)` (the
 * latter rejects with failed-precondition while the instance is running) and,
 * once cleared/terminated, the module-level `db` instance cannot be reused —
 * callers must reload the page whenever `terminated` is true (sign-out /
 * expiry / error-boundary reset). `clearIndexedDbPersistence` can still reject
 * after `terminate` succeeded (with `persistentMultipleTabManager()` another
 * same-origin tab holding IndexedDB open rejects with `failed-precondition`);
 * that case resolves `{ cleared: false, terminated: true }` rather than
 * pretending `db` is still usable. Memory-cache environments no-op.
 */
export async function clearPersistentFirestoreCache(): Promise<PersistentFirestoreCacheClearResult> {
  if (firestoreCacheKind !== "persistent" || typeof window === "undefined") {
    return { cleared: false, terminated: false };
  }
  if (!persistentFirestoreCacheClear) {
    persistentFirestoreCacheClear = (async () => {
      let terminated = false;
      try {
        const fs: any = await import("firebase/firestore");
        if (
          typeof fs.terminate !== "function" ||
          typeof fs.clearIndexedDbPersistence !== "function"
        ) {
          return { cleared: false, terminated: false };
        }
        await fs.terminate(db);
        terminated = true;
        try {
          await fs.clearIndexedDbPersistence(db);
          return { cleared: true, terminated: true };
        } catch (err: any) {
          // Another tab holding IndexedDB open must not strand this page on a
          // terminated client: report terminated so callers reload into a
          // fresh client (cold-boot guest recovery retries the disk clear).
          console.warn(
            "[Firebase] persistent Firestore IndexedDB clear failed (client terminated):",
            err?.message || String(err),
          );
          return { cleared: false, terminated: true };
        }
      } catch (err: any) {
        if (!terminated) persistentFirestoreCacheClear = null;
        console.warn(
          "[Firebase] persistent Firestore cache clear failed:",
          err?.message || String(err),
        );
        return { cleared: false, terminated };
      }
    })();
  }
  return persistentFirestoreCacheClear;
}

let appCheckInstance: import("firebase/app-check").AppCheck | null = null;
let appCheckInitPromise: Promise<boolean> | null = null;
let nativeAppCheckReady = false;

function isAppCheckReady(): boolean {
  return nativeAppCheckReady || appCheckInstance !== null;
}

/**
 * Initializes Firebase App Check on every platform. Web uses reCAPTCHA v3
 * (needs VITE_RECAPTCHA_SITE_KEY). Native shells (Capacitor) use Play
 * Integrity on Android / App Attest on iOS via @capacitor-firebase/app-check
 * (needs `npx cap sync` after install + Firebase-console app registration —
 * see PRODUCTION_RUNBOOK). No-ops without a site key (web), when already
 * initialized, or when the native plugin is missing (graceful null tokens —
 * server runs monitor mode until enforced). Safe to call at boot.
 */
async function attemptInitAppCheck(): Promise<boolean> {
  if (typeof window === "undefined") return false;
  try {
    const { Capacitor } = await import("@capacitor/core");
    if (Capacitor.isNativePlatform()) {
      try {
        const { FirebaseAppCheck } = await import("@capacitor-firebase/app-check");
        await FirebaseAppCheck.initialize();
        await FirebaseAppCheck.setTokenAutoRefreshEnabled({ enabled: true });
        nativeAppCheckReady = true;
      } catch {
        // Native plugin not synced/registered — tokens stay null until the
        // next `npx cap sync` + console enrollment. Never throws at boot.
      }
      return nativeAppCheckReady;
    }
    const siteKey = import.meta.env.VITE_RECAPTCHA_SITE_KEY as string | undefined;
    if (!siteKey) return false;
    const { initializeAppCheck, ReCaptchaV3Provider } = await import("firebase/app-check");
    if (import.meta.env.DEV && window.location.hostname === "localhost") {
      (self as any).FIREBASE_APPCHECK_DEBUG_TOKEN = true;
    }
    appCheckInstance = initializeAppCheck(app, {
      provider: new ReCaptchaV3Provider(siteKey),
      isTokenAutoRefreshEnabled: true,
    });
    return true;
  } catch {
    // Attestation unavailable — server runs monitor mode until enforced.
    return false;
  }
}

/**
 * Memoized init: concurrent and repeat callers share one attempt while it is
 * in flight (and after it succeeds). A failed attempt clears itself so the
 * next caller retries instead of being poisoned by a transient import
 * failure forever.
 */
function startAppCheckInit(): Promise<boolean> {
  const initPromise = attemptInitAppCheck();
  appCheckInitPromise = initPromise;
  void initPromise.then((ready) => {
    if (!ready && appCheckInitPromise === initPromise) {
      appCheckInitPromise = null;
    }
  });
  return initPromise;
}

export function initAppCheck(): Promise<void> {
  return (appCheckInitPromise ?? startAppCheckInit()).then(() => undefined);
}

/**
 * Awaits the memoized init (starting it when boot has not), with exactly one
 * retry when the first attempt failed — a token request that races boot init
 * or follows a transient import failure must not return null permanently.
 */
async function ensureAppCheckReady(): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (isAppCheckReady()) return true;
    const ready = await (appCheckInitPromise ?? startAppCheckInit());
    if (ready || isAppCheckReady()) return true;
  }
  return isAppCheckReady();
}

/**
 * Hard ceiling on a single App Check token fetch (init wait + native Play
 * Integrity / web reCAPTCHA bridge). App Check runs in monitor mode on prod,
 * so a wedged bridge must degrade to a missing header instead of hanging
 * every HTTP caller forever.
 */
export const APP_CHECK_TOKEN_TIMEOUT_MS = 4000;

const APP_CHECK_TIMEOUT_WARN_INTERVAL_MS = 60_000;
let lastAppCheckTimeoutWarnAtMs = Number.NEGATIVE_INFINITY;

function warnAppCheckTimeoutThrottled(): void {
  const now = Date.now();
  if (now - lastAppCheckTimeoutWarnAtMs < APP_CHECK_TIMEOUT_WARN_INTERVAL_MS) return;
  lastAppCheckTimeoutWarnAtMs = now;
  console.warn(
    `[Firebase] App Check token fetch exceeded ${APP_CHECK_TOKEN_TIMEOUT_MS}ms; omitting X-Firebase-AppCheck header.`,
  );
}

/**
 * Current App Check token for the X-Firebase-AppCheck header, or null when
 * uninitialized or when init/token retrieval exceeds APP_CHECK_TOKEN_TIMEOUT_MS.
 * A timed-out underlying attempt is not cancelled; its late settlement is
 * swallowed so it can never surface as an unhandled rejection.
 */
export async function getAppCheckToken(): Promise<string | null> {
  const underlying = (async (): Promise<string | null> => {
    if (!(await ensureAppCheckReady())) return null;
    if (nativeAppCheckReady) {
      try {
        const { FirebaseAppCheck } = await import("@capacitor-firebase/app-check");
        const { token } = await FirebaseAppCheck.getToken({ forceRefresh: false });
        return token || null;
      } catch {
        return null;
      }
    }
    if (!appCheckInstance) return null;
    try {
      const { getToken } = await import("firebase/app-check");
      const res = await getToken(appCheckInstance, false);
      return res.token;
    } catch {
      return null;
    }
  })();
  void underlying.catch(() => {});

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      warnAppCheckTimeoutThrottled();
      resolve(null);
    }, APP_CHECK_TOKEN_TIMEOUT_MS);
  });

  try {
    return await Promise.race([underlying, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
