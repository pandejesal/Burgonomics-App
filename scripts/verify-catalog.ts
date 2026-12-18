import { readFileSync } from "node:fs";
import { cert, getApps, initializeApp, type ServiceAccount } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { catalogBanner, resolveCatalogProjectId } from "./catalog-project.mjs";

// SEC (anonymous public-reads audit): firestore.rules now allows reads of the
// legacy `petpooja_*` mirrors to isStaff() only, and writes are server-only.
// This is a back-office verifier, not a customer client, so it authenticates as
// a service account: the Admin SDK bypasses client rules exactly like the
// catalog writer does. Do NOT add a public rules exception to make this tool
// work — staff credentials (or the Admin SDK) are the intended reader lane.
const serviceAccountPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;
if (!serviceAccountPath) {
  throw new Error(
    "GOOGLE_APPLICATION_CREDENTIALS must point to a service account key: " +
      "petpooja catalog reads are staff-only under firestore.rules.",
  );
}

let serviceAccount: ServiceAccount;
try {
  serviceAccount = JSON.parse(readFileSync(serviceAccountPath, "utf8")) as ServiceAccount;
} catch (err) {
  throw new Error(
    `Could not read the service account key at ${serviceAccountPath}: ${String(err)}`,
    { cause: err },
  );
}

// Resolved ONCE and reused for both the connection and the banner: the old
// banner hardcoded the staging id as "LIVE" while initializeApp honoured the
// env override, so a run against another project printed the wrong identity.
const configuredProjectId = resolveCatalogProjectId();
const app =
  getApps()[0] ??
  initializeApp({
    credential: cert(serviceAccount),
    projectId: configuredProjectId,
  });
// An already-initialised app is the truth; the configured id is only the plan.
const projectId = app.options.projectId ?? configuredProjectId;
const db = getFirestore(app);

async function main() {
  console.log("Fetching collections from Firestore...");
  const catSnap = await db.collection("petpooja_categories").get();
  const prodSnap = await db.collection("petpooja_products").get();

  console.log(`\n${catalogBanner(projectId)}`);
  console.log(`Categories count: ${catSnap.size}`);
  catSnap.docs.forEach((d) => {
    const c = d.data();
    console.log(` - Category: [${d.id}] ${c.name}`);
  });

  console.log(`\nTotal Products count: ${prodSnap.size}`);
  const catMap: Record<string, number> = {};
  prodSnap.docs.forEach((d) => {
    const p = d.data();
    const cat = (p.categoryId as string) || "unknown";
    catMap[cat] = (catMap[cat] || 0) + 1;
  });

  console.log("Products per category:", JSON.stringify(catMap, null, 2));

  const sampleWithAddons = prodSnap.docs.find((d) => {
    const p = d.data();
    return p.customizationGroups && p.customizationGroups.length > 0;
  });

  if (sampleWithAddons) {
    const p = sampleWithAddons.data();
    console.log(
      `\nSample Item with Modifiers: ${p.name} (ID: ${sampleWithAddons.id}, Price: Rs ${p.price})`,
    );
    console.log(`Customization Groups (${p.customizationGroups.length}):`);
    p.customizationGroups.forEach((g: any) => {
      console.log(
        `  * ${g.name} (${g.min}-${g.max}): ${g.options.map((o: any) => `${o.name} (+Rs ${o.price})`).join(", ")}`,
      );
    });
  }

  process.exit(0);
}

main().catch((err) => {
  console.error("Error verifying catalog:", err);
  process.exit(1);
});
