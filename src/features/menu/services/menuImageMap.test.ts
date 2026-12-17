import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  MENU_IMAGE_MAP,
  MENU_BANNER_IMAGE_SOURCES,
  MENU_IMAGE_VARIANT_WIDTHS,
  MENU_THUMB_VARIANT_WIDTHS,
  MENU_CARD_VARIANT_WIDTHS,
  menuImageSrcSet,
  menuImageVariants,
  menuImageVariantBase,
  resolveItemImage,
} from "./menuImageMap";

/**
 * Audit guard for the menu image map.
 *
 * Three regressions this pins down, all of which shipped at some point:
 *
 * 1. **Broken paths** — a mapping pointing at a file that was renamed during
 *    the `/images/menu/` reorganisation renders a silent skeleton (prod serves
 *    Linux, so near-miss casing 404s there while looking fine on Windows).
 * 2. **Shared paths** — two different items pointing at one file render
 *    pixel-identical rows in the same category (Kurkure Momos Burger ∕ Kurkure
 *    Momos, Cheese Jalapeño Burger ∕ Cheese Slice, Make It A Meal ∕ Any Classic
 *    Burger Meal, Onion Rings ∕ Classic Salted Fries, Peri Peri ∕ Peri Peri
 *    Fries).
 * 3. **Fallback leaks** — an upstream banner/placeholder URL surviving
 *    `resolveItemImage` and rendering as a product thumbnail.
 *
 * Known and deliberately NOT asserted: several *files* under `public/images/menu`
 * are byte-identical to each other even though no two items now map to the same
 * path (e.g. `big-bang-burgers/great-indian-burger.jpg` ==
 * `classic-burgers/veggie-loaded-burger.jpg`, and
 * `coolers/lemon-iced-tea.jpg` == `coolers/peach-iced-tea.jpg`). Re-sourcing
 * each from its own ULTRA FINAL MENU PICS original did not split them, because
 * the originals are themselves byte-identical pairs:
 * `Big Bang/Great Indian.jpg` == `Classic Burgers/Veggie loaded.jpg` and
 * `Beverages/Lemon Iced Tea.jpg` == `Beverages/Peach.jpg`. That is an upstream
 * asset-pipeline issue — the photo set has a single shot per family — not
 * something the mapping layer can resolve without inventing photos.
 */

const publicDir = fileURLToPath(new URL("../../../../public", import.meta.url));

function listPublicFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string, prefix: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), rel);
      else out.push(rel);
    }
  };
  walk(publicDir, "");
  return out;
}

const publicFiles = fs.existsSync(publicDir) ? listPublicFiles() : [];
const publicFileSet = new Set(publicFiles);
const publicFilesByLower = new Map(publicFiles.map((f) => [f.toLowerCase(), f]));

/** Same product or one upstream photo: POS spellings and site photo families. */
const SHARED_BY_DESIGN: ReadonlyArray<ReadonlyArray<string>> = [
  ["Hazlenut Cold Coffee", "Hazelnut Cold Coffee"],
  // burgonomics.com publishes one dipper shot and one UFO shot; using the real
  // shared photo beats an unrelated sibling's picture.
  ["Classic Dipper Burger", "Cheese Dipper Burger"],
  ["Galaxy Seal Hero Burger", "Orbit X Paneer Burger", "Cosmic Lava Cheese Burger"],
];

describe("menuImageMap — mapping integrity", () => {
  it("resolves against a real public/ directory", () => {
    expect(publicFiles.length).toBeGreaterThan(0);
  });

  it("maps every item to a file that exists, with exact casing", () => {
    const broken: string[] = [];
    for (const [name, value] of Object.entries(MENU_IMAGE_MAP)) {
      const rel = value.replace(/^\//, "");
      if (publicFileSet.has(rel)) continue;
      const caseHit = publicFilesByLower.get(rel.toLowerCase());
      broken.push(
        caseHit
          ? `${name} → ${value} (case mismatch, actual: /${caseHit})`
          : `${name} → ${value} (missing)`,
      );
    }
    expect(broken).toEqual([]);
  });

  it("uses root-absolute /images/ paths only", () => {
    const bad = Object.entries(MENU_IMAGE_MAP)
      .filter(([, value]) => !value.startsWith("/images/"))
      .map(([name, value]) => `${name} → ${value}`);
    expect(bad).toEqual([]);
  });

  it("gives every distinct item its own photo", () => {
    const ownersByPath = new Map<string, string[]>();
    for (const [name, value] of Object.entries(MENU_IMAGE_MAP)) {
      ownersByPath.set(value, [...(ownersByPath.get(value) ?? []), name]);
    }

    const violations: string[] = [];
    for (const [value, owners] of ownersByPath) {
      if (owners.length < 2) continue;
      const isKnownAlias = SHARED_BY_DESIGN.some(
        (group) => owners.length === group.length && group.every((name) => owners.includes(name)),
      );
      if (!isKnownAlias) violations.push(`${value} ← ${owners.join(" ∕ ")}`);
    }
    expect(violations).toEqual([]);
  });

  it("covers every item that has no photo of its own upstream", () => {
    // `references/verification/8.2/integration-gate.json → nullImageItems`:
    // these fall through to this map, so each must have an explicit entry.
    const nullImageItems = [
      "American Burger",
      "BlueBerry Shake",
      "Cheese Dipper Burger",
      "Cheese Jalapeño Burger",
      "Cheese Slice",
      "Classic Dipper Burger",
      "Cosmic Lava Cheese Burger",
      "Gochuchang Burger",
      "Kurkure Momos Burger",
      "Make It A Meal",
      "Mint Fries",
      "Onion Rings (5 pcs.)",
      "Orbit X Paneer Burger",
    ];
    const missing = nullImageItems.filter((name) => !MENU_IMAGE_MAP[name]);
    expect(missing).toEqual([]);
  });
});

describe("resolveItemImage — precedence and fallbacks", () => {
  it("prefers an explicit upstream photo over the map", () => {
    expect(resolveItemImage("American Burger", "/images/menu/custom/own-photo.jpg")).toBe(
      "/images/menu/custom/own-photo.jpg",
    );
  });

  it("ignores upstream banner/placeholder URLs and uses the item's photo", () => {
    expect(resolveItemImage("American Burger", "/images/menu/banners/hero-meal.jpg")).toBe(
      MENU_IMAGE_MAP["American Burger"],
    );
    expect(resolveItemImage("Veg Momos", "/img/placeholder.png")).toBe(MENU_IMAGE_MAP["Veg Momos"]);
  });

  it("never returns a banner/placeholder as the final answer", () => {
    // Unmapped name + banner URL: the banner must not leak through.
    const resolved = resolveItemImage("Seasonal Special", "/images/menu/banners/myob-banner.jpg");
    expect(resolved).not.toContain("banner");
    expect(publicFileSet.has(resolved.replace(/^\//, ""))).toBe(true);
  });

  it("matches the map case-insensitively after trimming", () => {
    expect(resolveItemImage("  great indian burger ")).toBe(MENU_IMAGE_MAP["Great Indian Burger"]);
    expect(resolveItemImage("CHEESE BURST BURGER")).toBe(MENU_IMAGE_MAP["Cheese Burst Burger"]);
  });

  it("resolves known aliases (POS spelling variants) to one photo", () => {
    expect(resolveItemImage("Hazlenut Cold Coffee")).toBe(resolveItemImage("Hazelnut Cold Coffee"));
  });

  it("resolves unmapped keyword families to files that exist", () => {
    const samples = [
      "Mystery Brownie",
      "Mystery Shake",
      "House Iced Coffee",
      "Truffle Pizza",
      "Alfredo Pasta",
      "Steamed Momos Special",
      "Loaded Fries Special",
      "Chef Burger",
      "Seasonal Special",
    ];
    for (const name of samples) {
      const resolved = resolveItemImage(name);
      expect(publicFileSet.has(resolved.replace(/^\//, "")), `${name} → ${resolved}`).toBe(true);
    }
  });
});

/**
 * Responsive variants — the payload fix.
 *
 * The row card is a 96px box that used to download a 900-1200px JPEG (149KB
 * average). `scripts/compress-menu-images.mjs` writes WebP candidates at
 * 96/192/384/768; these tests are the contract between that script and the
 * components:
 *
 * 1. the srcSet the helper builds names files that actually exist (a stale
 *    script run used to be invisible until the browser 404'd a thumbnail);
 * 2. the candidate is tiny — a regression that silently re-encodes at quality
 *    100 or at source width would keep the test green but ship the old payload;
 * 3. unknown photos return `null`, so an admin upload is never rewritten into a
 *    path the generator never produced.
 */
describe("menuImageSrcSet — responsive variant contract", () => {
  const variantDir = path.join(publicDir, "images/menu/web");
  const widthOf = (candidate: string) => Number(candidate.split(" ")[1].replace("w", ""));

  const srcSetCandidates = (srcSet: string) => srcSet.split(", ");

  it("builds a 96/192/384 srcSet for the 96px row thumbnail", () => {
    const srcSet = menuImageSrcSet(MENU_IMAGE_MAP["Hero Burger"]);
    expect(srcSet).toBe(
      [
        "/images/menu/web/classic-burgers-hero-burger-96.webp 96w",
        "/images/menu/web/classic-burgers-hero-burger-192.webp 192w",
        "/images/menu/web/classic-burgers-hero-burger-384.webp 384w",
      ].join(", "),
    );
    expect(srcSetCandidates(srcSet!).map(widthOf)).toEqual([96, 192, 384]);
  });

  it("builds 384/768 candidates for card and hero slots", () => {
    const srcSet = menuImageSrcSet(MENU_IMAGE_MAP["Veg Momos"], MENU_CARD_VARIANT_WIDTHS);
    expect(srcSet).toBe(
      "/images/menu/web/momos-veg-momos-fried-384.webp 384w, /images/menu/web/momos-veg-momos-fried-768.webp 768w",
    );
    expect(srcSetCandidates(srcSet!).map(widthOf)).toEqual([384, 768]);
  });

  it("keeps folder names in the stem so same-named files cannot collide", () => {
    // Both exist and both are mapped-adjacent; a basename-only stem would give
    // them one variant set (and one of them the wrong pixels).
    expect(menuImageSrcSet("/images/menu/pizza/tandoori-paneer-pizza.jpg")).toContain(
      "/images/menu/web/pizza-tandoori-paneer-pizza-96.webp",
    );
    expect(
      menuImageSrcSet("/images/menu/tandoori paneer.jpg", MENU_CARD_VARIANT_WIDTHS),
    ).toBeNull();
  });

  it("never folds two mapped photos onto one variant stem", () => {
    // Two source files can be distinct and still fold to one stem
    // (`tandoori paneer.jpg` / `tandoori_paneer.jpg` in the partner set). If a
    // mapped pair ever does, one product would quietly serve the other's
    // pixels — the exact bug the per-item-photo rule exists to prevent.
    const owners = new Map<string, string[]>();
    for (const [name, src] of Object.entries(MENU_IMAGE_MAP)) {
      const base = menuImageVariantBase(src.replace("/images/menu/", ""));
      owners.set(base, [...(owners.get(base) ?? []), name]);
    }
    const collisions = [...owners].filter(([, names]) => names.length > 1);
    // Shared-by-design aliases legitimately share a photo (and its stem).
    const unexpected = collisions.filter(
      ([, names]) => !SHARED_BY_DESIGN.some((group) => group.every((n) => names.includes(n))),
    );
    expect(unexpected).toEqual([]);
  });

  it("returns null for photos the generator does not own", () => {
    for (const src of [
      undefined,
      null,
      "",
      "https://firebasestorage.googleapis.com/v0/b/bucket/o/menu%2Fburger.jpg",
      "data:image/png;base64,iVBORw0KGgo=",
      "/burgonomics-logo.png",
      // Explicit upstream photo that exists but was never through the script.
      "/images/menu/custom/own-photo.jpg",
      // Already a generated candidate: nothing to derive from it.
      "/images/menu/web/classic-burgers-hero-burger-96.webp",
    ]) {
      expect(menuImageSrcSet(src as string), String(src)).toBeNull();
      expect(menuImageVariants(src as string), String(src)).toBeNull();
    }
  });

  it("drops widths the generator never emits instead of inventing candidates", () => {
    const widths = [12, 96, 2000, 768];
    expect(menuImageVariants(MENU_IMAGE_MAP["Hero Burger"], widths)?.map((v) => v.width)).toEqual([
      96, 768,
    ]);
    expect(menuImageSrcSet(MENU_IMAGE_MAP["Hero Burger"], [])).toBeNull();
  });

  it("normalises names exactly the way the generator does", () => {
    expect(menuImageVariantBase("classic-burgers/hero-burger.jpg")).toBe(
      "classic-burgers-hero-burger",
    );
    // Space, plus, dot and capitals all fold to the same separator.
    expect(menuImageVariantBase("coke + cheese burst.png")).toBe("coke-cheese-burst");
    expect(menuImageVariantBase("Jr. Hero.jpeg")).toBe("jr-hero");
    expect(menuImageVariantBase("Café Burger.png")).toBe("cafe-burger");
    expect(menuImageVariantBase("beverages/classic-cold-coffee.webp")).toBe(
      "beverages-classic-cold-coffee",
    );
  });

  it("has a WebP file for every candidate of every mapped photo", () => {
    const missing: string[] = [];
    const mapped = Object.entries(MENU_IMAGE_MAP);
    for (const [name, src] of mapped) {
      const variants = menuImageVariants(src, MENU_IMAGE_VARIANT_WIDTHS);
      if (!variants) {
        missing.push(`${name} → ${src} (no variants: run scripts/compress-menu-images.mjs)`);
        continue;
      }
      for (const variant of variants) {
        const onDisk = path.join(publicDir, variant.url.replace(/^\//, ""));
        if (!fs.existsSync(onDisk)) missing.push(`${name} → ${variant.url} (missing)`);
      }
    }
    expect(fs.existsSync(variantDir), `variant directory ${variantDir}`).toBe(true);
    expect(missing).toEqual([]);
  });

  it("covers the keyword fallbacks and the default photo too", () => {
    const samples = ["Chef Burger", "Mystery Brownie", "Seasonal Special", "Loaded Fries Special"];
    for (const name of samples) {
      const resolved = resolveItemImage(name);
      const variants = menuImageVariants(resolved);
      expect(variants, `${name} → ${resolved}`).not.toBeNull();
      for (const variant of variants!) {
        expect(fs.existsSync(path.join(publicDir, variant.url.replace(/^\//, "")))).toBe(true);
      }
    }
  });

  it("cuts the thumbnail payload by at least 80% versus the original", () => {
    let originalBytes = 0;
    let thumbBytes = 0;
    for (const src of Object.values(MENU_IMAGE_MAP)) {
      const original = path.join(publicDir, src.replace(/^\//, ""));
      const thumb = menuImageVariants(src)?.[0];
      if (!thumb) continue;
      originalBytes += fs.statSync(original).size;
      thumbBytes += fs.statSync(path.join(publicDir, thumb.url.replace(/^\//, ""))).size;
    }
    expect(originalBytes).toBeGreaterThan(0);
    expect(thumbBytes / originalBytes).toBeLessThan(0.2);
  });

  it("declares the width sets the generators use", () => {
    expect(MENU_THUMB_VARIANT_WIDTHS).toEqual([96, 192, 384]);
    expect(MENU_CARD_VARIANT_WIDTHS).toEqual([384, 768]);
    // Every slot width must be a generated width.
    for (const width of [...MENU_THUMB_VARIANT_WIDTHS, ...MENU_CARD_VARIANT_WIDTHS]) {
      expect(MENU_IMAGE_VARIANT_WIDTHS).toContain(width);
    }
  });
});

/**
 * The Home promo posters are repo-owned files that no *item* maps to, so they
 * are registered separately. Without that the widest photo surface in the app
 * (a 2:1 poster up to ~490px) kept downloading the 1200px JPEG.
 */
describe("menuImageSrcSet — home banner posters", () => {
  it("gives every registered banner real 384/768 candidates on disk", () => {
    expect(MENU_BANNER_IMAGE_SOURCES.length).toBeGreaterThan(0);
    for (const src of MENU_BANNER_IMAGE_SOURCES) {
      expect(publicFileSet.has(src.replace(/^\//, "")), `${src} exists`).toBe(true);
      const srcSet = menuImageSrcSet(src, MENU_CARD_VARIANT_WIDTHS);
      expect(srcSet, `${src} has candidates`).not.toBeNull();
      for (const candidate of (srcSet as string).split(", ")) {
        const url = candidate.split(" ")[0];
        expect(fs.existsSync(path.join(publicDir, url.replace(/^\//, ""))), `${src} → ${url}`).toBe(
          true,
        );
      }
    }
  });

  it("never claims candidates for a banner path the generator did not produce", () => {
    expect(
      menuImageSrcSet("/images/menu/banners/seasonal-special-banner.jpg", MENU_CARD_VARIANT_WIDTHS),
    ).toBeNull();
    expect(
      menuImageSrcSet(
        "https://firebasestorage.googleapis.com/v0/b/bucket/o/banner.jpg",
        MENU_CARD_VARIANT_WIDTHS,
      ),
    ).toBeNull();
  });
});
