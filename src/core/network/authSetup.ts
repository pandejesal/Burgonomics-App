/**
 * One-time HTTP auth wiring (called from the root bootstrap effect).
 *
 * The interceptor registry on `httpClient` was built for exactly this but
 * nothing ever registered: tokens were never attached and 401s never
 * retried. This closes that gap centrally so the first httpClient-backed
 * repository call is authenticated from day one.
 *
 * - Request: injects a FRESH Firebase ID token per request (never the
 *   15-minute store copy, which may have expired mid-session) plus the
 *   `X-Firebase-AppCheck` token when App Check is available (monitor mode:
 *   best-effort, never blocks the request when unconfigured).
 * - Error: on 401, force-refreshes the Firebase token once and retries.
 */
import { auth } from "@/core/config/firebase";
import { appConfig } from "@/core/config";
import { defaultFunctionsBase } from "@/core/config/functionsBase";
import { httpClient } from "./httpClient";

let wired = false;

/**
 * Origins the Firebase ID token may be sent to: the configured API origin
 * (relative requests resolve there) and the Cloud Functions origin
 * (absolute requests built from `defaultFunctionsBase()`), plus the dev
 * loopback emulator. `HttpClient.resolveUrl` deliberately allows ANY https
 * absolute URL (Functions legitimately lives off-origin), so the token —
 * not the transport — carries the origin policy: attaching it
 * unconditionally leaked a valid ID token to whatever absolute URL a
 * caller (or a future refactor) passed.
 */
function allowedApiOrigins(): Set<string> {
  const origins = new Set<string>();
  let functionsBase: string | undefined;
  try {
    functionsBase = defaultFunctionsBase();
  } catch {
    functionsBase = undefined; // unconfigured build: base origin only
  }
  for (const base of [appConfig.api.baseUrl, functionsBase]) {
    if (!base) continue;
    try {
      origins.add(new URL(base).origin);
    } catch {
      /* an unparseable configured base names no origin to trust */
    }
  }
  return origins;
}

function isAllowedApiUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    try {
      parsed = new URL(url, appConfig.api.baseUrl);
    } catch {
      return false;
    }
  }
  if (allowedApiOrigins().has(parsed.origin)) return true;
  // Dev-only loopback emulator (parity with HttpClient's cleartext policy).
  return (
    !!import.meta.env?.DEV &&
    parsed.protocol === "http:" &&
    /^(localhost|127\.0\.0\.1|\[::1\]|10\.0\.2\.2)$/i.test(parsed.hostname)
  );
}

export function setupHttpAuth(): void {
  if (wired) return;
  wired = true;

  httpClient.useRequest(async (req) => {
    if (!isAllowedApiUrl(req.url)) {
      // Off-origin: attach nothing, and strip any caller-supplied credential
      // so a token can never leave the configured API origins.
      const headers = Object.fromEntries(
        Object.entries(req.headers).filter(
          ([name]) =>
            name.toLowerCase() !== "authorization" && name.toLowerCase() !== "x-firebase-appcheck",
        ),
      );
      return { ...req, headers };
    }
    const headers: Record<string, string> = { ...req.headers };
    try {
      const { getAppCheckToken } = await import("@/core/config/firebase");
      const appCheckToken = await getAppCheckToken();
      if (appCheckToken) headers["x-firebase-appcheck"] = appCheckToken;
    } catch {
      // App Check unconfigured/uninitialized (or mocked without it): never
      // let attestation failure break an authenticated API call.
    }
    try {
      const token = await auth.currentUser?.getIdToken();
      if (token) {
        headers.authorization = `Bearer ${token}`;
      }
    } catch {
      // Offline / token fetch failed — send unauthenticated, let 401 handle it.
    }
    return { ...req, headers };
  });

  httpClient.useError(async (err, req) => {
    if (!err || (err as { status?: unknown }).status !== 401) throw err;
    // A 401 from off-origin must not trigger a token-refresh retry that
    // would attach the refreshed credential to that origin.
    if (!isAllowedApiUrl(req.url)) throw err;
    const user = auth.currentUser;
    if (!user) throw err;
    // Terminal 401: the forced refresh failed, or the retried request was
    // still rejected. The session is dead (revoked/disabled) — expire it
    // locally through the same fence sessionWatch uses, instead of leaving
    // the store believing it is authenticated while every call fails.
    const expireTerminalSession = async () => {
      try {
        const { useAuthStore } = await import("@/features/auth/state/authStore");
        await useAuthStore.getState().expireSession({ uid: user.uid });
      } catch {
        /* expiry is best-effort here; the original 401 still propagates */
      }
    };
    if ((req.meta as Record<string, unknown> | undefined)?.__authRetried) {
      await expireTerminalSession();
      throw err;
    }
    let token: string;
    try {
      token = await user.getIdToken(true);
    } catch {
      await expireTerminalSession();
      throw err;
    }
    return httpClient.request({
      ...req,
      meta: { ...req.meta, __authRetried: true },
      headers: { ...req.headers, authorization: `Bearer ${token}` },
    });
  });
}
