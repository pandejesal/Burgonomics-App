import type { Plugin } from "vite";
import { isProductionApiUrl } from "./production-url.mjs";

/**
 * The one Firebase project a production bundle may point at.
 *
 * Background (customer parity with the partner guard): the production check
 * used to be satisfied by a live Razorpay key and HTTPS API bases alone, so a
 * production-mode build could still be produced with
 * `VITE_FIREBASE_PROJECT_ID=burgonomics-7faa8` — the STAGING project — and ship
 * a bundle whose Firestore/Auth traffic, and any data read or written with it,
 * belonged to staging. `.env.example` ships exactly that staging id, which is
 * how it reaches a release lane unnoticed.
 *
 * A project id must now be set AND equal the allowlisted production id. A
 * blank/unset id is a hard error too: `src/core/config/firebase.ts` throws at
 * module load when `VITE_FIREBASE_PROJECT_ID` is missing, so a production
 * bundle built without it can only boot into the config-error screen and ship
 * broken. Failing at build time names the variable instead. The live-key,
 * VITE_APP_ENV and HTTPS base guards below are untouched.
 */
export const PRODUCTION_PROJECT_ID = "burgonomics-prod";

/** Known non-production Firebase projects, refused by name for a clear error. */
export const NON_PRODUCTION_PROJECT_IDS = ["burgonomics-7faa8"] as const;

function assertProductionProjectId(env: Record<string, string | undefined>): void {
  const projectId = (env.VITE_FIREBASE_PROJECT_ID ?? "").trim();
  if (projectId === "") {
    throw new Error(
      `Production requires VITE_FIREBASE_PROJECT_ID to equal the allowlisted production ` +
        `project id (${PRODUCTION_PROJECT_ID}); it is unset. The app throws at boot without it.`,
    );
  }
  if (projectId === PRODUCTION_PROJECT_ID) return;
  const known = (NON_PRODUCTION_PROJECT_IDS as readonly string[]).includes(projectId.toLowerCase());
  throw new Error(
    `Production requires VITE_FIREBASE_PROJECT_ID to equal the allowlisted production project ` +
      `id (${PRODUCTION_PROJECT_ID}); ` +
      (known
        ? `${projectId} is a non-production (staging/demo) project.`
        : `got ${projectId}, which is not allowlisted.`),
  );
}

export function assertReleaseConfig(mode: string, env: Record<string, string | undefined>): void {
  const key = env.VITE_RAZORPAY_KEY_ID || env.VITE_RAZORPAY_KEY || "";
  if (mode === "development") return;
  if (mode === "staging") {
    if (key.startsWith("rzp_live_")) throw new Error("Staging cannot use a Razorpay LIVE key");
    // A staging build may only use test keys, but test keys do not make the
    // backend safe: with VITE_FIREBASE_PROJECT_ID=burgonomics-prod it would
    // still read and write PRODUCTION Firestore/Auth. The staging project id
    // (or an unset id) stays allowed; only the production project is refused.
    const projectId = (env.VITE_FIREBASE_PROJECT_ID ?? "").trim();
    if (projectId === PRODUCTION_PROJECT_ID)
      throw new Error(
        `Staging cannot point at the production Firebase project (${PRODUCTION_PROJECT_ID})`,
      );
    return;
  }
  // Backend identity is checked first: a production build aimed at a
  // non-production Firebase project is the more dangerous mistake of the two,
  // and it must not be masked by a key/URL complaint.
  assertProductionProjectId(env);
  if (!/^rzp_live_[A-Za-z0-9]{8,}$/.test(key))
    throw new Error(
      "Production requires VITE_RAZORPAY_KEY_ID with a valid LIVE publishable key (not test, blank or placeholder)",
    );
  if (env.VITE_APP_ENV !== "production")
    throw new Error("Production requires VITE_APP_ENV=production");
  for (const name of ["VITE_API_BASE_URL", "VITE_PAYMENTS_API_BASE_URL"]) {
    const value = env[name] || (name === "VITE_API_BASE_URL" ? env.VITE_API_URL : "");
    // Same predicate as the native CLI (scripts/production-url.mjs): HTTPS,
    // no URL credentials, no local/loopback/placeholder host.
    if (!isProductionApiUrl(value))
      throw new Error(`Production requires ${name} with a real HTTPS URL`);
  }
}

export function releaseConfigGuard(): Plugin {
  return {
    name: "production-release-config",
    configResolved(config) {
      if (config.command === "build") assertReleaseConfig(config.mode, config.env);
    },
  };
}
