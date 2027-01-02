import type { MenuCategory } from "@/features/menu/services/menuService";

type ShortcutKey = "burgers" | "meals" | "wraps" | "sides" | "drinks";

interface ShortcutDefinition {
  readonly key: ShortcutKey;
  readonly label: string;
  readonly categoryKeys: readonly string[];
  readonly imageUrl: string | null;
  readonly alternateImageUrl: string | null;
}

export interface HomeMenuShortcut {
  readonly key: ShortcutKey;
  readonly label: string;
  readonly members: readonly MenuCategory[];
  readonly imageUrl: string | null;
  readonly alternateImageUrl: string | null;
}

// Presentation groups only: these keys are never POS IDs or menu filters.
const SHORTCUTS: readonly ShortcutDefinition[] = [
  {
    key: "burgers",
    label: "Burgers",
    categoryKeys: [
      "burgers",
      "big-bang-burgers",
      "classic-burgers",
      "sizzling",
      "sydney-s-viral",
      "ufo-burgers",
    ],
    imageUrl: "/images/menu/classic-burgers/hero-burger.jpg",
    alternateImageUrl: "/images/menu/classic-burgers/mexican-mafia-burger.jpg",
  },
  {
    key: "meals",
    label: "Meals",
    categoryKeys: ["meals", "combos", "burger-combos"],
    imageUrl: "/images/menu/combos/big-bang-meal.jpg",
    alternateImageUrl: "/images/menu/combos/2-jr-hero-burger.jpg",
  },
  {
    key: "wraps",
    label: "Wraps",
    categoryKeys: ["wraps"],
    imageUrl: null,
    alternateImageUrl: null,
  },
  {
    key: "sides",
    label: "Sides",
    categoryKeys: ["sides"],
    imageUrl: "/images/menu/fries/salted-fries.jpg",
    alternateImageUrl: "/images/menu/fries/peri-peri-fries.jpg",
  },
  {
    key: "drinks",
    label: "Shakes & Drinks",
    categoryKeys: ["shakes", "coolers", "cold-coffee"],
    imageUrl: "/images/menu/thick-shakes/oreo-shake.jpg",
    alternateImageUrl: "/images/menu/thick-shakes/chocolate-shake.jpg",
  },
];

function normalizeCategoryKey(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

const COMBO_OR_MEAL_TOKEN = /(^|-)(combo|combos|meal|meals)($|-)/;
const BURGER_KEY_PREFIXES = [
  "big-bang-burgers-",
  "classic-burgers-",
  "ufo-burgers-",
  "sydney-s-viral-burger",
  "sizzling-burger",
] as const;

function matchesShortcutKey(shortcut: ShortcutDefinition, normalizedValue: string): boolean {
  if (!normalizedValue) return false;
  if (shortcut.categoryKeys.includes(normalizedValue)) return true;
  if (shortcut.key !== "burgers") return false;
  // Exclude combos/meals (e.g. "Burger Combos", "Classic Burgers Combo") and
  // non-burger sizzling items (e.g. "Sizzling Brownie") while matching
  // Petpooja size/variant suffixes like "classic-burgers-3-5-inch".
  if (COMBO_OR_MEAL_TOKEN.test(normalizedValue)) return false;
  return BURGER_KEY_PREFIXES.some((prefix) => normalizedValue.startsWith(prefix));
}

/** Only intersect categories derived from the selected store's loaded products. */
export function resolveHomeMenuShortcuts(
  categories: readonly MenuCategory[],
): readonly HomeMenuShortcut[] {
  if (categories.length === 0) return [];

  return SHORTCUTS.map((shortcut) => {
    const members = categories.filter((category) => {
      if (typeof category.id !== "string" || !category.id.trim()) return false;
      const nameMatches = matchesShortcutKey(shortcut, normalizeCategoryKey(category.name));
      // No Wraps POS ID has been verified; only a loaded category named Wraps qualifies.
      const idMatches =
        shortcut.key !== "wraps" && matchesShortcutKey(shortcut, normalizeCategoryKey(category.id));
      return nameMatches || idMatches;
    });
    return {
      key: shortcut.key,
      label: shortcut.label,
      members,
      imageUrl: members.length > 0 ? shortcut.imageUrl : null,
      alternateImageUrl: members.length > 0 ? shortcut.alternateImageUrl : null,
    };
  });
}
