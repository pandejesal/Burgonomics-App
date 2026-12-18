/**
 * catalog-project.mjs -- pure project-id resolution and honest labelling for
 * scripts/verify-catalog.ts.
 *
 * verify-catalog connects with a service account (Admin SDK) and used to print
 * a hardcoded "LIVE CATALOG VERIFICATION (burgonomics-7faa8)" banner while
 * initializeApp() honoured FIREBASE_PROJECT_ID: a run against any other project
 * was mislabelled, and the staging project was called LIVE. The banner is now
 * derived from the SAME resolved id the app is initialised with.
 */

/** The staging/demo Firebase project (.env.example, the demo lanes). */
export const STAGING_PROJECT_ID = "burgonomics-7faa8";

/** The one Firebase project a production release may point at. */
export const PRODUCTION_PROJECT_ID = "burgonomics-prod";

/**
 * Resolve the project verify-catalog connects to: FIREBASE_PROJECT_ID when
 * set, otherwise the staging default the old banner hardcoded.
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function resolveCatalogProjectId(env = process.env) {
  const configured = String(env.FIREBASE_PROJECT_ID ?? "").trim();
  return configured === "" ? STAGING_PROJECT_ID : configured;
}

/**
 * Honest lane label: only the allowlisted production project is LIVE.
 * @param {string} projectId
 * @returns {"LIVE" | "NON-PRODUCTION"}
 */
export function catalogLane(projectId) {
  return String(projectId).trim() === PRODUCTION_PROJECT_ID ? "LIVE" : "NON-PRODUCTION";
}

/**
 * The banner line, derived from the resolved project id.
 * @param {string} projectId
 * @returns {string}
 */
export function catalogBanner(projectId) {
  return `=== CATALOG VERIFICATION (${catalogLane(projectId)}: ${projectId}) ===`;
}
