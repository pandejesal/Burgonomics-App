// catalog-project.test.mjs -- pure guard for verify-catalog's project banner.
//
// The back-office verifier used to print a hardcoded staging project id as
// "LIVE" while connecting to whatever FIREBASE_PROJECT_ID named. The label must
// follow the SAME resolved id the app is initialised with, and only the
// allowlisted production project may be called LIVE.
//
// Run: node --test scripts/catalog-project.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PRODUCTION_PROJECT_ID,
  STAGING_PROJECT_ID,
  catalogBanner,
  catalogLane,
  resolveCatalogProjectId,
} from "./catalog-project.mjs";

test("the project id is resolved once from the env override, defaulting to staging", () => {
  assert.equal(resolveCatalogProjectId({}), STAGING_PROJECT_ID);
  assert.equal(resolveCatalogProjectId({ FIREBASE_PROJECT_ID: "   " }), STAGING_PROJECT_ID);
  assert.equal(
    resolveCatalogProjectId({ FIREBASE_PROJECT_ID: "burgonomics-prod" }),
    PRODUCTION_PROJECT_ID,
  );
  assert.equal(
    resolveCatalogProjectId({ FIREBASE_PROJECT_ID: "custom-project" }),
    "custom-project",
  );
});

test("only the production project is labelled LIVE", () => {
  assert.equal(catalogLane(PRODUCTION_PROJECT_ID), "LIVE");
  // The old banner called the staging project LIVE. It is not.
  assert.equal(catalogLane(STAGING_PROJECT_ID), "NON-PRODUCTION");
  assert.equal(catalogLane("burgonomics-dev"), "NON-PRODUCTION");
  assert.equal(
    catalogBanner(STAGING_PROJECT_ID),
    "=== CATALOG VERIFICATION (NON-PRODUCTION: burgonomics-7faa8) ===",
  );
  assert.match(catalogBanner(PRODUCTION_PROJECT_ID), /LIVE: burgonomics-prod/);
});
