/**
 * Review lane 5, finding 7 (honesty) — the DEV location toast in stores.tsx
 * claimed a mock Bandra-coordinate fallback that does not exist
 * (`useLocationPermission` resolves coordinates or nothing). The message must
 * report the GPS failure honestly and never invent a fallback.
 */
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(resolve(here, "stores.tsx"), "utf8");

describe("stores DEV location toast honesty", () => {
  it("never claims a mock/simulated coordinate fallback", () => {
    expect(src).not.toMatch(/bandra/i);
    expect(src).not.toMatch(/simulated location/i);
    expect(src).not.toMatch(/mock.*coordinates/i);
    expect(src).not.toMatch(/fell back to/i);
  });
});
