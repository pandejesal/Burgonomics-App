import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
export function generateAasa(teamId) {
  if (!teamId) return null;
  if (!/^[A-Z0-9]{10}$/.test(teamId) || /TEAMID|PLACEHOLDER/.test(teamId))
    throw new Error("TEAM_ID must be the real 10-character Apple application-identifier prefix");
  return {
    applinks: {
      apps: [],
      // Shared hosts serve one document, so authorize both app IDs - but ORDER
      // matters: Apple walks `details` in array order and the FIRST match wins.
      // This repo's AASA ships with the customer hosting target, so the
      // customer app is first (the partner repo keeps its own app first on its
      // host, where /orders/* would otherwise always resolve to the customer
      // app when both are installed).
      details: [
        {
          appID: `${teamId}.com.burgonomics`,
          paths: [
            "/orders",
            "/orders/*",
            "/menu",
            "/menu/*",
            "/profile",
            "/profile/*",
            "/support",
            "/support/*",
          ],
        },
        { appID: `${teamId}.com.burgonomics.partner`, paths: ["/orders/*", "/tickets/*"] },
      ],
    },
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const target = "public/.well-known/apple-app-site-association";
  // Remove stale output before validation; a failed build never leaves fake data.
  rmSync(target, { force: true });
  const document = generateAasa(process.env.TEAM_ID);
  if (document) {
    mkdirSync("public/.well-known", { recursive: true });
    writeFileSync(target, JSON.stringify(document, null, 2) + "\n");
  } else console.log("TEAM_ID unset: Apple association file omitted.");
}
