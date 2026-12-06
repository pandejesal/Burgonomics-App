/**
 * Static menu descriptions (source: owner-provided "Descriptions of items.xlsx",
 * reviewed 2026-10-25). Firestore/Petpooja descriptions win when present; this
 * map fills the gap for products whose POS record carries no description, so the
 * customer never sees a blank card. Encoding/truncation issues in the source
 * spreadsheet were corrected against the public menu copy.
 *
 * Copy style (2026-12-06): plain sentences over the ingredients the sheet lists.
 * Marketing adjectives ("ultimate", "irresistible", "elevate") were removed, no
 * ingredient or attribute was added — `menuDescriptions.authenticity.test.ts`
 * locks that in.
 */
export const MENU_DESCRIPTIONS: Record<string, string> = {
  "hero burger":
    "A crispy Veggie Aloo Patty with fresh tomatoes, onions, smoky Chipotle and Burger sauce.",
  "jr hero burger":
    "A crispy Aloo Patty with fresh veggies, Burger sauce and a mild kick of spice.",
  "korean kimchi burger":
    "A crispy Veggie Aloo Patty with tangy kimchi, spicy veggies and Korean sauces.",
  "mexican mafia burger": "Mexican Patty, zesty sauce, fresh onions, tomatoes, and jalapeños.",
  "veggie loaded burger": "A veggie patty with fresh lettuce, tomatoes and onions.",
  "kurkure momos burger":
    "Crispy Kurkure-coated momos with fresh onion and lettuce in a soft toasted bun.",
  "cheese jalapeno burger":
    "Crispy patty with cheese and spice, sliced jalapeños, crisp lettuce and ghost pepper sauce in a soft toasted bun.",
  "american burger":
    "A crispy patty with fresh lettuce, tomato, sliced jalapeños, black olives and smoky chipotle dip in a soft toasted bun.",
  "tandoori paneer burger":
    "Double-layered paneer patties with mozzarella-filled Italian stuffing, fresh veggies and a spicy tandoori flavour.",
  "cheese burst burger":
    "Cheese burst patty with onions, tomatoes, lettuce and our signature sauces.",
  "super hero burger": "Aloo Tikki and Cheese Burst patties together in one burger.",
  "great indian burger":
    "Jumbo veggie patty with fresh tomato, onion, lettuce, burger sauce and spicy kadhai gravy.",
  "gochuchang burger":
    "Crispy veg patty with spicy Gochujang sauce, fresh lettuce, tomato and onion in a soft toasted bun.",
  "galaxy seal hero burger":
    "A juicy patty with crisp lettuce, fresh tomato and crunchy onion, sealed in a soft bun.",
  "orbit x paneer burger":
    "An Italian stuffed patty with crisp lettuce, tomato, onion, paneer and green chilli in a soft bun.",
  "cosmic lava cheese burger":
    "A cheese and spicy patty with fresh lettuce, tomato and a cheese slice in a soft toasted bun.",
  "classic dipper burger":
    "A crispy patty with fresh lettuce, onion and tomato in a soft bun, served with creamy cheese dip sauce and crunchy nachos.",
  "cheese dipper burger":
    "A crispy patty with fresh lettuce, tomato and ghost pepper sauce in a soft toasted bun, served with sauce and crunchy nachos.",
  "veg momos": "Crispy fried momos stuffed with fresh vegetables.",
  "veg cheese momos": "Fried momos filled with cheese and sweet corn.",
  "kurkure momos": "Vegetable momos coated in a crunchy Kurkure-style crust and fried golden.",
  "classic salted fries": "Crispy golden fries with a sprinkle of salt.",
  "peri peri fries": "Fries tossed in peri peri seasoning for a spicy kick.",
  "peri peri cheese fries": "Fries with peri peri seasoning and a creamy cheese topping.",
  "dirty fries": "Fries topped with signature sauces and chopped jalapeños.",
  "onion rings 5 pcs": "Crispy onion rings in a seasoned batter, fried golden.",
  "mint fries": "Fries tossed in mint seasoning and aromatic herbs.",
  "any classic burger meal": "Any classic burger with crispy fries and a drink.",
  "any big bang burger meal": "Any Big Bang Burger with fries and a cold drink.",
  "jr hero burger meal": "A Jr Hero burger in a soft bun with a patty and fresh onions.",
  "2 jr hero burger": "Two Jr Hero burgers with soft buns, patties and onions.",
  "white sauce pasta": "Pasta tossed in a creamy Alfredo cheese sauce.",
  "arrabiata pasta": "Pasta in a tangy, spicy tomato sauce with chilli.",
  "pink sauce pasta": "Pasta in a mix of creamy Alfredo and tangy tomato sauce.",
  "margherita pizza": "Pizza with fresh tomato sauce and melted cheese on a baked crust.",
  "the veg overload pizza": "Pizza topped with a generous mix of fresh vegetables.",
  "cheese heaven pizza": "Pizza topped with plenty of gooey cheese.",
  "tandoori paneer pizza":
    "Pizza topped with smoky tandoori paneer, onion, capsicum, cheese and tandoori sauce.",
  "irish cold coffee": "Coffee with a hint of Irish cream, served chilled.",
  "classic cold coffee": "Cold coffee, sweet and creamy, served chilled.",
  "hazlenut cold coffee": "Espresso, milk and hazelnut syrup over ice.",
  "peach iced tea": "Iced tea with sweet peach flavour, served chilled.",
  "kokum iced tea": "A cooling, tangy kokum drink, served chilled.",
  "masala coke": "Classic Coke with a spicy masala blend.",
  "lemon iced tea": "Brewed tea with lemon, sugar syrup and ice.",
  "oreo shake": "Chilled milk and vanilla blended with Oreo biscuits and cookie syrup.",
  "chocolate shake": "Chocolate blended with chilled milk and chocolate syrup.",
  "blueberry shake": "Chilled milk and vanilla blended with blueberry syrup.",
  "strawberry oreo shake":
    "Milk and vanilla blended with strawberry, Oreo biscuits and strawberry syrup.",
  "chocolate brownie": "A fudgy chocolate brownie with a rich chocolate taste.",
};

/** Normalize an item name for tolerant matching across POS spelling drift. */
export function normalizeMenuName(name: string | undefined | null): string {
  return String(name ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

export function lookupMenuDescription(name: string | undefined | null): string {
  const key = normalizeMenuName(name);
  if (!key) return "";
  return MENU_DESCRIPTIONS[key] ?? "";
}
