import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Second copy pass over the customer app.
 *
 * The first pass removed menu puffery (see
 * `src/features/menu/services/menuDescriptions.authenticity.test.ts`). This
 * guard covers the remaining marketing phrasing, decorative glyphs and
 * emoji-as-icon tells on the order, cart, checkout, store and profile
 * surfaces.
 *
 * Every check is a full literal snippet copied from the source, so a partial
 * or reworded reintroduction still fails. It pins copy only: prices, product
 * names, routes and behaviour are untouched by this pass and are not asserted
 * here.
 */

const root = process.cwd();

function source(relativePath: string): string {
  return readFileSync(join(root, relativePath), "utf8");
}

type Surface = {
  readonly file: string;
  /** Exact snippets that must appear in the file. */
  readonly present: readonly string[];
  /** Exact snippets that must not appear. */
  readonly absent: readonly string[];
};

const SURFACES: readonly Surface[] = [
  {
    file: "src/features/tracking/hooks/usePorterLiveTracking.ts",
    present: [
      'stageName = "Preparing your order";',
      'stageDescription = "The kitchen is preparing your burgers.";',
      'stageDescription = "Your order was handed over. Thanks for ordering.";',
    ],
    absent: ["Freshly Grilling", "Chefs are assembling", "Enjoy your feast"],
  },
  {
    file: "src/features/tracking/components/DeliveryStepTracker.tsx",
    present: [
      'sub: "Order complete",',
      'text-success">Complete</span>',
      "            Advance stage",
    ],
    absent: ["Enjoy Feast", "Complete ✓", "Advance Stage"],
  },
  {
    file: "src/routes/checkout.tsx",
    present: ['description="Add items from the menu before checking out."'],
    absent: ["delicious 100%"],
  },
  {
    file: "src/routes/order-confirmation.$orderId.tsx",
    present: [
      'content: "Your 100% Pure Veg order is being prepared.",',
      "Order sent to kitchen",
      "<span>Track your order live</span>",
      '? "Paid"',
    ],
    absent: [
      "Your delicious 100% Pure Veg burgers",
      "Order sent to kitchen ✓",
      '"Paid ✓"',
      // The track CTA lost its decorative ArrowRight; the icon is gone from the
      // whole file, so a re-added arrow fails here even if re-placed elsewhere.
      "ArrowRight",
    ],
  },
  {
    file: "src/features/orders/components/OrderSuccessCelebration.tsx",
    present: ["Your order is being prepared."],
    absent: ["in the works"],
  },
  {
    file: "src/routes/profile.favorites.tsx",
    present: ['description="Tap the heart on any burger or combo to save it here."'],
    absent: ["1-tap", "instant"],
  },
  {
    file: "src/routes/profile.notifications.tsx",
    present: ['title="No notifications"'],
    absent: ["caught up", '"Nothing here"'],
  },
  {
    file: "src/routes/about.tsx",
    present: [
      "Our menu, offers and combos come from our kitchen team and reflect what each store is",
      "Made in India",
    ],
    absent: ["culinary team", "♥", "Made with"],
  },
  {
    file: "src/features/offers/components/BOGOBanner.tsx",
    present: ["<span>1+1 offer</span>"],
    absent: ["Signature BOGO"],
  },
  {
    file: "src/features/profile/components/GuestProfilePrompt.tsx",
    present: ['label: "Member offers"'],
    absent: ["Exclusive member"],
  },
  {
    file: "src/features/offers/components/CouponCard.tsx",
    present: ["more to apply"],
    absent: ["to unlock"],
  },
  {
    file: "src/features/offers/hooks/useCouponValidation.ts",
    present: ["more to apply this offer"],
    absent: ["to unlock this offer"],
  },
  {
    file: "src/features/stores/components/StoreCard.tsx",
    present: [
      "\\nAddress: ${store.address}\\nPhone: ${store.phone}",
      "\n                Delivery available\n",
      "\n                Takeaway available\n",
      "\n                Dine-in available\n",
      "\n              Store actions\n",
      'className="mb-2 tracking-wider font-semibold text-[10px]"',
    ],
    absent: [
      "📍",
      "📞",
      "✓ Delivery Available",
      "✓ Takeaway Available",
      "✓ Dine-in Available",
      "Store Actions",
      "mb-2 uppercase tracking-wider",
    ],
  },
  {
    file: "src/features/checkout/components/AddressSelector.tsx",
    present: ['km from {activeStore?.name ?? "outlet"}', "Switch to Takeaway (Self-Pickup)"],
    absent: ["📍", "ArrowRight"],
  },
  {
    file: "src/routes/cart.tsx",
    present: ["<span>See the menu</span>", '"Kitchen Closed" : "Proceed to Checkout"'],
    absent: ["ArrowRight"],
  },
  {
    file: "src/features/cart/components/FloatingCartBar.tsx",
    present: ["<span>View Cart</span>"],
    absent: ["ArrowRight"],
  },
  {
    file: "src/features/checkout/components/QuickAuthSheet.tsx",
    present: ['"Get Verification Code"'],
    absent: ["ArrowRight"],
  },
  {
    file: "src/features/menu/services/menuDescriptions.ts",
    present: [
      "Cheese burst patty with onions, tomatoes, lettuce and our sauces.",
      '"dirty fries": "Fries topped with our sauces and chopped jalapeños.",',
    ],
    absent: ["signature sauces"],
  },
];

describe("customer copy pass 2 — plain language, no decorative glyphs", () => {
  it.each(SURFACES)("$file keeps the plain copy", ({ file, present }) => {
    const text = source(file);
    for (const snippet of present) {
      expect(text, `${file} is missing: ${snippet}`).toContain(snippet);
    }
  });

  it.each(SURFACES)("$file has dropped the marketing tells", ({ file, absent }) => {
    const text = source(file);
    for (const snippet of absent) {
      expect(text, `${file} still contains: ${snippet}`).not.toContain(snippet);
    }
  });

  it("covers every file the pass touched", () => {
    // A silently dropped entry would let a surface regress unseen.
    expect(SURFACES).toHaveLength(18);
  });
});
