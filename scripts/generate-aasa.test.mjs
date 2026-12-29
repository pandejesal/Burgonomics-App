import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateAasa } from "./generate-aasa.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("no team means no publishable association document", () =>
  assert.equal(generateAasa(""), null));
test("placeholder and malformed team IDs cannot publish", () => {
  for (const id of ["TEAMID", "bad team", "123"]) assert.throws(() => generateAasa(id), /TEAM_ID/);
});
test("real team binds only the intended bundle", () => {
  // A synthetic, shape-valid id: it exists only as a positive fixture here and
  // must never be copied into operator documentation (guard below).
  const data = generateAasa("AB12CD34EF");
  assert.ok(JSON.stringify(data).includes("AB12CD34EF.com.burgonomics"));
  assert.equal(JSON.stringify(data).includes("TEAMID"), false);
});
test("this host's OWN app comes first, because Apple resolves details in order", () => {
  const details = generateAasa("AB12CD34EF").applinks.details;
  assert.equal(details.length, 2);
  // Apple walks `details` in array order and the FIRST match wins. This repo
  // deploys its AASA with the customer hosting target, so a /orders/* link
  // must resolve to the customer app first; the partner repo keeps its own
  // app first for the same reason on its host.
  assert.equal(details[0].appID, "AB12CD34EF.com.burgonomics");
  assert.deepEqual(details[0].paths, [
    "/orders",
    "/orders/*",
    "/menu",
    "/menu/*",
    "/profile",
    "/profile/*",
    "/support",
    "/support/*",
  ]);
  assert.equal(details[1].appID, "AB12CD34EF.com.burgonomics.partner");
  assert.deepEqual(details[1].paths, ["/orders/*", "/tickets/*"]);
});

/**
 * W7-R2-F1: every literal `TEAM_ID=<value>` an operator can copy out of the
 * build guides must be REJECTED by the generator. The guide used to show
 * `TEAM_ID=AB12CD34EF`, which passes `^[A-Z0-9]{10}$` and is not a placeholder
 * token, so a Mac operator who copy-pasted it produced an AASA for a team that
 * does not exist. Pinning the docs to a generator-rejected example is what makes
 * the mistake fail loudly at build time instead of silently at link time.
 */
test("every documented TEAM_ID example is rejected by the generator", () => {
  const documents = ["mac-build.sh", "MAC_INSTRUCTIONS.txt", "NATIVE-RELEASE.md"];
  const literals = [];
  for (const relative of documents) {
    let text;
    try {
      text = readFileSync(path.join(ROOT, relative), "utf8");
    } catch {
      continue; // a guide that does not exist in this checkout has no literal
    }
    for (const [, value] of text.matchAll(/TEAM_ID=([A-Za-z0-9_${}]+)/g))
      literals.push({ relative, value });
  }
  assert.ok(literals.length >= 2, "documented TEAM_ID literals not found — scan is vacuous");
  for (const { relative, value } of literals) {
    assert.throws(
      () => generateAasa(value),
      /TEAM_ID/,
      `${relative} documents TEAM_ID=${value}, which the generator would ACCEPT as a real team`,
    );
  }
});
