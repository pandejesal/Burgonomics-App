import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Grep contract: no customer code path reads the private outlet ids from a
 * store document any more. The partner-branch id must not appear anywhere in
 * non-test source. The POS id may appear in exactly ONE place — the
 * transitional fallback inside menuService that runs only while the
 * menu-scope endpoint is unavailable (deleted when the field is removed) —
 * and nowhere else.
 */

const SRC_ROOT = join(process.cwd(), "src");
const ALLOWED_POS_ID_FILE = "src/features/menu/services/menuService.ts";

async function sourceFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await sourceFiles(full)));
    else if (
      /\.(ts|tsx)$/.test(entry.name) &&
      !entry.name.includes(".test.") &&
      entry.name !== "vite-env.d.ts"
    ) {
      files.push(full);
    }
  }
  return files;
}

describe("outlet id grep contract", () => {
  it("never reads partnerBranchId from non-test source", async () => {
    const offenders: string[] = [];
    for (const file of await sourceFiles(SRC_ROOT)) {
      const text = await readFile(file, "utf8");
      if (text.includes("partnerBranchId")) offenders.push(relative(process.cwd(), file));
    }
    expect(offenders).toEqual([]);
  });

  it("reads the POS rest id only in the menuService transitional fallback", async () => {
    const offenders: string[] = [];
    let allowedOccurrences = 0;
    for (const file of await sourceFiles(SRC_ROOT)) {
      const rel = relative(process.cwd(), file).split("\\").join("/");
      const text = await readFile(file, "utf8");
      const occurrences = text.split("petpoojaRestId").length - 1;
      if (occurrences === 0) continue;
      if (rel === ALLOWED_POS_ID_FILE) allowedOccurrences += occurrences;
      else offenders.push(`${rel} (${occurrences})`);
    }
    expect(offenders).toEqual([]);
    expect(allowedOccurrences).toBe(1);
  });
});
