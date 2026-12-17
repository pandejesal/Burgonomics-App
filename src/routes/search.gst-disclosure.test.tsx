/** @vitest-environment jsdom */
/**
 * W4-R1-F2 / W4-R2-F3 — the GST-exclusive price disclosure must appear on the
 * Search results price list.
 *
 * Menu qualifies every listed price with `GST_EXCLUSIVE_PRICE_NOTE` (prices
 * exclude GST; 5% is added at checkout) while Search results showed bare ₹
 * prices. The note is single-sourced from `shared/pricing/gstDisclosure` and
 * rendered once above the result cards — never retyped on the screen.
 */
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type TestProduct = {
  id: string;
  name: string;
  description: string;
  badges: unknown[];
  veg: boolean;
  price: number;
  imageUrl: string;
  fallbackImageUrl: string;
  customizable: boolean;
};

const harness = vi.hoisted(() => ({
  state: {
    query: "burger" as string,
    status: "ready" as string,
    results: [] as TestProduct[],
    suggestions: [] as unknown[],
    trending: [] as unknown[],
    recent: [] as string[],
    kind: "all" as string,
    error: undefined as string | undefined,
    total: 1 as number | undefined,
    pageSize: 30,
    loadingMore: false,
    setQuery: (q: string) => {
      harness.state.query = q;
    },
    setKind: (k: string) => {
      harness.state.kind = k;
    },
    submit: () => Promise.resolve(),
    loadMore: () => Promise.resolve(),
    fetchSuggestions: () => Promise.resolve(),
    fetchTrending: () => Promise.resolve(),
    removeRecent: () => undefined,
    clearRecent: () => undefined,
    lastUrlSyncedQuery: undefined as string | undefined,
    markUrlSynced: () => undefined,
  },
  searchParams: {} as Record<string, unknown>,
  navigate: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: Record<string, unknown>) => ({
    options,
    useSearch: () => harness.searchParams,
  }),
  useNavigate: () => harness.navigate,
}));

vi.mock("@/features/menu/state/searchStore", () => {
  const hook = (selector: (s: typeof harness.state) => unknown) => selector(harness.state);
  return { useSearchStore: Object.assign(hook, { persist: { rehydrate: () => undefined } }) };
});

vi.mock("@/features/stores/state/storeStore", () => ({
  useStoreSelection: (selector: (s: { activeStore: { id: string } }) => unknown) =>
    selector({ activeStore: { id: "store-1" } }),
}));

vi.mock("@/shared/layouts/AppShell", () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock("@/shared/components/common/Text", () => ({
  Text: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}));
vi.mock("@/shared/components/feedback/EmptyState", () => ({
  EmptyState: ({ title }: { title: string }) => <div>{title}</div>,
}));
vi.mock("@/shared/components/feedback/FailureState", () => ({
  FailureState: ({ title }: { title: string }) => <div>{title}</div>,
}));
vi.mock("@/features/menu/components/MenuSkeleton", () => ({
  MenuSkeleton: () => <div data-testid="skeleton" />,
}));
vi.mock("@/features/menu/components/MenuProductCard", () => ({
  MenuProductCard: ({ product }: { product: TestProduct }) => (
    <div data-testid="product-card" data-id={product.id}>
      {product.name} ₹{product.price}
    </div>
  ),
}));
vi.mock("@/features/menu/components/ProductCustomizerModal", () => ({
  ProductCustomizerModal: () => null,
}));
vi.mock("@/features/cart", () => ({
  cartRepository: { addItem: vi.fn() },
  FloatingCartBar: () => null,
}));
vi.mock("@/shared/hooks/useHydrated", () => ({ useHydrated: () => true }));
vi.mock("@/core/services/haptics", () => ({
  HapticService: { impact: vi.fn(), selection: vi.fn() },
}));
vi.mock("@/core/errors/userMessages", () => ({ toUserMessage: (x: unknown) => String(x) }));
vi.mock("@/lib/utils", () => ({
  cn: (...parts: unknown[]) => parts.filter(Boolean).join(" "),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

import { GST_EXCLUSIVE_PRICE_NOTE } from "@/shared/pricing/gstDisclosure";
import { Route } from "./search";

const SearchPage = (Route as unknown as { options: { component: React.ComponentType } }).options
  .component;

const burger: TestProduct = {
  id: "prod_search_1",
  name: "Smashed Classic",
  description: "",
  badges: [],
  veg: true,
  price: 149,
  imageUrl: "",
  fallbackImageUrl: "",
  customizable: false,
};

let host: HTMLDivElement;
let root: Root | null = null;

beforeEach(() => {
  harness.searchParams = {};
  Object.assign(harness.state, {
    query: "burger",
    status: "ready",
    results: [burger],
    suggestions: [],
    trending: [],
    recent: [],
    kind: "all",
    error: undefined,
    total: 1,
    loadingMore: false,
  });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  document.body.innerHTML = "";
});

describe("Search route — GST-exclusive disclosure on the results price list", () => {
  it("renders the single-sourced GST note with the result cards", async () => {
    await act(async () => {
      root!.render(<SearchPage />);
    });

    expect(host.querySelectorAll('[data-testid="product-card"]').length).toBeGreaterThan(0);
    const note = host.querySelector('[data-testid="search-gst-note"]');
    expect(note).not.toBeNull();
    expect(note!.textContent).toBe(GST_EXCLUSIVE_PRICE_NOTE);
    // Exactly once for the whole results surface.
    expect(host.querySelectorAll('[data-testid="search-gst-note"]')).toHaveLength(1);
    // The surface shows a bare ₹ price; the note qualifies it.
    expect(host.textContent).toContain("Smashed Classic ₹149");
  });
});
