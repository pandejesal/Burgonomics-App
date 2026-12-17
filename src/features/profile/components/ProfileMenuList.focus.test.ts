/**
 * F7 — the profile menu rows removed the focus outline and replaced it with a
 * background tint only. A visible focus ring must survive, matching the
 * OrderCard precedent (`focus-visible:ring-2 focus-visible:ring-primary`).
 *
 * Static assertion: both interactive variants (Link and button) are in the same
 * file, and a behavioral render would need the whole router context, so the
 * class strings are checked directly.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const source = readFileSync(
  join(process.cwd(), "src/features/profile/components/ProfileMenuList.tsx"),
  "utf8",
);

describe("ProfileMenuList keyboard focus visibility", () => {
  it("pairs every focus-visible outline removal with a focus ring", () => {
    const focusClasses = source.match(/focus-visible:outline-none/g) ?? [];
    const ringClasses = source.match(/focus-visible:ring-2/g) ?? [];
    expect(focusClasses.length).toBe(2); // Link + button
    expect(ringClasses.length).toBe(focusClasses.length);
    expect(source).toContain("focus-visible:ring-primary");
    expect(source).toContain("focus-visible:ring-inset");
  });
});
