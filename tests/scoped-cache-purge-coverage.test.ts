/** @vitest-environment jsdom */
/**
 * PII lane — support-ticket + online-draft caches must die with the account.
 *
 * Pre-fix: `burgonomics_customer_tickets:<uid>` (free-text descriptions that
 * routinely contain phone numbers, addresses and order details) and
 * `burg.pendingOnlineDraft.v1::<uid>` were written per-uid but
 * `USER_SCOPED_CACHE_KEYS` omitted them, so an erasure logout / account
 * deletion left them on the device.
 *
 * The static scan below pins the invariant going forward: every per-uid
 * (`::uid`, legacy `:uid`, or dot-suffixed `.uid`) localStorage key constructed
 * under `src/features/**` — via a `${BASE}` interpolation OR a literal prefix
 * (`` `burgonomics:payment_reconciliation:${uid}` ``) — must appear in
 * `USER_SCOPED_CACHE_KEYS`, so a future scoped writer cannot be forgotten.
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  purgeScopedLocalCaches,
  scopedStorageKey,
  USER_SCOPED_CACHE_KEYS,
} from "../src/features/auth/utils/scopedPersistence";
import { PENDING_ONLINE_DRAFT_BASE_KEY } from "../src/features/payments/services/pendingOnlineDraft";
import { ticketsKeyFor } from "../src/features/support/hooks/useCustomerTickets";

const UID = "uid_ticket_erasure";
const OTHER_UID = "uid_ticket_other";

const FEATURES_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "features");

function allSources(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      found.push(...allSources(full));
    } else if (/\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry)) {
      found.push(full);
    }
  }
  return found;
}

/** Module-level `NAME = "literal"` and `NAME = ["a","b"].join(".")`. */
function buildConstMap(files: string[]): Map<string, string> {
  const map = new Map<string, string>();
  const literal = /(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*"([^"]+)"/g;
  const joined =
    /(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*\[((?:"[^"]+"\s*,?\s*)+)\]\.join\(\s*"\."\s*\)/g;
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(literal)) map.set(match[1], match[2]);
    for (const match of text.matchAll(joined)) {
      const parts = [...match[2].matchAll(/"([^"]+)"/g)].map((part) => part[1]);
      map.set(match[1], parts.join("."));
    }
  }
  return map;
}

function resolveBase(expr: string, consts: Map<string, string>): string | null {
  const trimmed = expr.trim();
  const asLiteral = /^"([^"]+)"$/.exec(trimmed);
  if (asLiteral) return asLiteral[1];
  if (/^[A-Za-z_$][\w$]*$/.test(trimmed)) return consts.get(trimmed) ?? null;
  return null;
}

/**
 * Every per-uid localStorage key base constructed under src/features:
 * - `scopedStorageKey(BASE, …)` first arguments,
 * - `…StorageKey("literal", …)` call-site literals (generic helpers),
 * - `` `${BASE}:…${uid}` `` / `` `${BASE}::${uid}` `` / `` `${BASE}.${uid}` ``
 *   templates in files that touch localStorage,
 * - literal-prefix templates (`` `literal:${uid}` `` / `` `literal::${uid}` `` /
 *   `` `literal.${uid}` ``) in files that touch localStorage — the shape the
 *   `${BASE}` rule cannot see (payment reconciliation / gateway return).
 */
function discoverScopedBases(files: string[], consts: Map<string, string>): string[] {
  const bases = new Set<string>();
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    if (file.endsWith("scopedPersistence.ts")) continue; // generic wrappers; callers are scanned
    for (const match of text.matchAll(/scopedStorageKey\(\s*([^,)]+)/g)) {
      const resolved = resolveBase(match[1], consts);
      // Unresolvable here means a caller-supplied parameter of a generic
      // helper — concrete call sites are covered by the rules below.
      if (resolved) bases.add(resolved);
    }
    for (const match of text.matchAll(/[A-Za-z_$][\w$]*StorageKey\(\s*"([^"]+)"/g)) {
      bases.add(match[1]);
    }
    if (!text.includes("localStorage")) continue;
    for (const match of text.matchAll(/\$\{([^}]+)\}(?:::|\.|:)\$\{\s*uid\s*\}/g)) {
      const resolved = resolveBase(match[1], consts);
      if (resolved) bases.add(resolved);
    }
    // Literal-prefix shape: `` `literal:${uid}` `` — no `${BASE}` interpolation
    // for the rule above to resolve. Key-like literals only (no `/` paths,
    // no spaces) so Firestore paths etc. cannot masquerade as storage keys.
    for (const match of text.matchAll(/`([^`$\n{}]+?)(?:::|\.|:)\$\{\s*uid\s*\}/g)) {
      if (/^[A-Za-z0-9_.:-]+$/.test(match[1])) bases.add(match[1]);
    }
  }
  return [...bases].sort();
}

describe("scoped cache purge coverage", () => {
  it("purges the support-ticket cache for the deleted uid only", () => {
    const mine = ticketsKeyFor(UID);
    const other = ticketsKeyFor(OTHER_UID);
    window.localStorage.setItem(
      mine,
      JSON.stringify([{ id: "t1", description: "Call 9876543210" }]),
    );
    window.localStorage.setItem(other, JSON.stringify([{ id: "t2" }]));
    window.localStorage.setItem("burgonomics_customer_tickets", JSON.stringify([{ id: "guest" }]));

    const removed = purgeScopedLocalCaches(UID);

    expect(removed).toContain(mine);
    expect(window.localStorage.getItem(mine)).toBeNull();
    expect(window.localStorage.getItem(other)).not.toBeNull();
    expect(window.localStorage.getItem("burgonomics_customer_tickets")).not.toBeNull();
  });

  it("purges the pending online draft for the deleted uid", () => {
    const mine = scopedStorageKey(PENDING_ONLINE_DRAFT_BASE_KEY, UID);
    window.localStorage.setItem(mine, JSON.stringify({ orderId: "ord_x" }));

    purgeScopedLocalCaches(UID);

    expect(window.localStorage.getItem(mine)).toBeNull();
  });

  it("purges the uid-scoped payment records (literal-prefix `:uid` shape) for the deleted uid only", () => {
    const bases = ["burgonomics:payment_reconciliation", "burgonomics:payment_gateway_return"];
    for (const base of bases) {
      expect(USER_SCOPED_CACHE_KEYS).toContain(base);
      const mine = `${base}:${UID}`;
      const other = `${base}:${OTHER_UID}`;
      window.localStorage.setItem(mine, JSON.stringify({ orderId: "ord_secret" }));
      window.localStorage.setItem(other, JSON.stringify({ orderId: "ord_other" }));

      const removed = purgeScopedLocalCaches(UID);

      expect(removed).toContain(mine);
      expect(window.localStorage.getItem(mine)).toBeNull();
      expect(window.localStorage.getItem(other)).not.toBeNull();
    }
  });

  it("lists every scoped base key written under src/features/**", () => {
    const files = allSources(FEATURES_DIR);
    const consts = buildConstMap(files);
    const discovered = discoverScopedBases(files, consts);

    expect(discovered.length).toBeGreaterThan(0);
    // Dot-suffixed writer (`notificationPrefsStorageKey`) must be discovered.
    expect(discovered).toContain("burg.notifPrefs.v1");
    // Literal-prefix `…:${uid}` writers must be discovered.
    expect(discovered).toContain("burgonomics:payment_reconciliation");
    expect(discovered).toContain("burgonomics:payment_gateway_return");
    const missing = discovered.filter(
      (base) => !(USER_SCOPED_CACHE_KEYS as readonly string[]).includes(base),
    );
    expect(missing).toEqual([]);
  });
});
