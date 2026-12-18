/**
 * Outlet ordering hours — single source of truth for the CUSTOMER APP.
 *
 * An outlet's OWN configured hours decide when this app lets a customer order.
 * Precedence:
 *
 *   staff close (`storeStatusOverride` / `isOpen: false`)
 *     → `stores/{id}.hours`
 *     → `admin_stores/{id}.hours`
 *     → `branches/{id}.operatingHours`
 *
 * There is NO fallback window. If no source carries hours, the outlet is held
 * CLOSED with `hoursUnconfigured: true` ("Outlet hours are not configured
 * yet."): inventing 11:00–23:00 would open a shop nobody configured for it
 * (fail-closed decision, 2026-11-30). The documented 11:00 AM – 11:00 PM
 * constants below remain exported for copy/reference only and are never used
 * to open an outlet.
 *
 * The backend has a SEPARATE hours gate, not this resolver: `isStorefrontOpen`
 * in `functions/src/modules/payments/outletStatus.ts` (the gate behind
 * `POST /checkout/fees`, `createPaymentOrder` and `createCashOrder`) evaluates
 * `stores/{id}.hours` in IST and refuses an online order outside them with
 * `STORE_CLOSED`. The two are expected to AGREE on the same document: same IST
 * clock, same overnight (`close < open`) rule, same "configured but unreadable
 * = closed", same staff/POS-close precedence. They are still separate code
 * paths, so a rule change must be made in both places.
 *
 * Documented divergence: only the client gate fails closed on a schedule-less
 * outlet. The server keeps the legacy explicit `isOpen` switch for stores with
 * no `hours` (see `isStorefrontOpen`); this app holds such an outlet CLOSED
 * with `hoursUnconfigured` until hours are configured (fail-closed decision,
 * 2026-11-30). That asymmetry is deliberate and always errs on the side of not
 * taking an order.
 *
 * Verified 18 Dec 2026 against the server implementation. An earlier version of
 * this comment claimed the backend had no hours gate at all; it does.
 *
 * Hours are always interpreted in Asia/Kolkata, regardless of the device
 * timezone. A handset set to UTC must not see the kitchen open at 05:30.
 * Overnight windows (`close < open`) are supported. A malformed source is
 * skipped in favour of the next one. If no source parses but at least one was
 * configured, the outlet is held CLOSED and `hoursInvalid` is set. Nothing here
 * throws.
 */

/** IANA zone every configured schedule is expressed in. */
export const KITCHEN_TIME_ZONE = "Asia/Kolkata";

/** Nominal window, minutes past midnight IST. Reference copy only — never a gate. */
export const KITCHEN_OPEN_MINUTES = 11 * 60;
/** Nominal window, minutes past midnight IST. Reference copy only — never a gate. */
export const KITCHEN_CLOSE_MINUTES = 23 * 60;

export const KITCHEN_OPEN_LABEL = "11:00 AM";
export const KITCHEN_CLOSE_LABEL = "11:00 PM";

/** Legacy constant: the default-window message, still used by older copy. */
export const KITCHEN_CLOSED_MESSAGE = `We are currently closed. Kitchen opens at ${KITCHEN_OPEN_LABEL}.`;
/** A staff close is not a schedule — never tell a customer when it will end. */
export const KITCHEN_CLOSED_BY_STAFF_MESSAGE =
  "This outlet is closed by staff right now. Online orders can't be placed. Please try again later.";

/** Which document supplied the window actually used for this verdict. */
export type OutletHoursSource = "staff" | "store" | "admin_store" | "branch" | "default";

export interface KitchenHoursState {
  /** True while the outlet is taking online orders. */
  isOpen: boolean;
  /** Minutes past midnight IST right now. */
  minutesNow: number;
  /** Minutes until the kitchen opens. 0 while open (and while unknown). */
  minutesUntilOpen: number;
  /** Minutes until the kitchen closes. 0 while closed (and while unknown). */
  minutesUntilClose: number;
  /** The resolved opening source; `"staff"` means a manual close won. */
  source: OutletHoursSource;
  /** Resolved opening time in 12-hour form, e.g. `"08:00 AM"`. "" when unknown. */
  openLabel: string;
  /** Resolved closing time in 12-hour form, e.g. `"11:00 PM"`. "" when unknown. */
  closeLabel: string;
  /** True only for a staff/manual close, never for a schedule gap. */
  closedByStaff: boolean;
  /**
   * True when an outlet *has* configured hours but they cannot be parsed.
   * The outlet is treated as closed (fail closed), and callers must not claim a
   * reopening time.
   */
  hoursInvalid: boolean;
  /**
   * True when NO source carries a schedule at all. The outlet is treated as
   * closed and no window is invented (fail-closed decision, 2026-11-30);
   * callers must show the unknown reason rather than an opening time.
   */
  hoursUnconfigured: boolean;
}

/** Documents the pure resolver is allowed to consider. */
export interface OutletHoursDocuments {
  /** `stores/{id}` (the customer-facing storefront). */
  store?: any | null;
  /** `admin_stores/{id}` — the partner directory mirror. */
  adminStore?: any | null;
  /** `branches/{id}` — may carry staff flags and `operatingHours`. */
  branch?: any | null;
  /** Injectable clock; defaults to now. */
  now?: Date;
}

const MINUTES_PER_DAY = 24 * 60;
let defaultHoursWarningLogged = false;

/** Test-only: clear the once-per-process fallback warning latch. */
export function resetDefaultHoursWarningForTests(): void {
  defaultHoursWarningLogged = false;
}

function logDefaultHoursOnce(reason: string, outcome: string): void {
  if (defaultHoursWarningLogged) return;
  defaultHoursWarningLogged = true;
  console.warn(`[outletHours] ${reason}; ${outcome}.`);
}

/**
 * Parses `"11:00 AM"`, `"08:00"`, `"23:30"` into minutes past midnight.
 * Returns `null` for anything else — a bad document must never crash a menu.
 *
 * Exported because two storefront components print a stored hours value
 * directly to the customer, and the database legitimately contains BOTH
 * formats (measured 28 Nov 2026: `stores/demo.hours` and all 25
 * `branches/*.operatingHours` use 12-hour, while `stores/str_003.hours` used
 * 24-hour). Printing the raw string therefore showed "closes at 11:00 PM" on
 * one card and "closes at 23:30" on the next.
 */
export function parseHourMinute(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = /^\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*$/i.exec(value);
  if (!match) return null;
  const rawHour = Number(match[1]);
  const minute = Number(match[2] ?? "0");
  if (!Number.isInteger(rawHour) || !Number.isInteger(minute) || minute < 0 || minute > 59)
    return null;
  const meridiem = match[3]?.toLowerCase();
  let hour = rawHour;
  if (meridiem) {
    if (rawHour < 1 || rawHour > 12) return null;
    hour = (rawHour % 12) + (meridiem === "pm" ? 12 : 0);
  } else if (rawHour > 23) {
    return null;
  }
  return hour * 60 + minute;
}

function formatHourMinute(minutes: number): string {
  const hour24 = Math.floor(minutes / 60) % 24;
  const minute = minutes % 60;
  const suffix = hour24 < 12 ? "AM" : "PM";
  const hour12 = hour24 % 12 || 12;
  return `${String(hour12).padStart(2, "0")}:${String(minute).padStart(2, "0")} ${suffix}`;
}

/**
 * Normalises any stored hours string to the 12-hour form the rest of the UI
 * speaks (`"11:00 PM"`), or returns the input unchanged when it cannot be
 * parsed — a display helper must never blank out a real value.
 *
 * Storefront cards used to interpolate the raw document string, so a shop
 * storing 24-hour hours printed "closes at 23:30" beside a shop printing
 * "closes at 11:00 PM". This is the one place that fixes the boundary.
 */
export function formatStoredHour(value: unknown): string {
  const minutes = parseHourMinute(value);
  return minutes === null ? (typeof value === "string" ? value : "") : formatHourMinute(minutes);
}

/**
 * Both stored hours as minutes past midnight, or `null` when either side is
 * unreadable. Display code that is about to promise an opening time must gate
 * on this: `formatStoredHour` deliberately returns an unparseable string
 * unchanged (so a real value is never blanked), which means it alone cannot
 * tell "11:00 AM" from "11:00 A.M.".
 */
export function parseStoredHours(
  hours: { open: unknown; close: unknown } | null | undefined,
): { open: number; close: number } | null {
  if (!hours || typeof hours !== "object") return null;
  const open = parseHourMinute(hours.open);
  const close = parseHourMinute(hours.close);
  // `open === close` is not a schedule: resolveOutletOpenState rejects it, so a
  // display that accepted it would promise a window the gate does not believe.
  if (open === null || close === null || open === close) return null;
  return { open, close };
}

interface ParsedHours {
  open: number;
  close: number;
}

/** Reads one document's hours field; malformed values are treated as absent. */
function parseConfiguredHours(doc: any, field: "hours" | "operatingHours"): ParsedHours | null {
  const raw = doc && typeof doc === "object" ? (doc as any)[field] : null;
  if (!raw || typeof raw !== "object") return null;
  const open = parseHourMinute((raw as any).open);
  const close = parseHourMinute((raw as any).close);
  if (open === null || close === null || open === close) return null;
  return { open, close };
}

/** Shown when an outlet has hours configured but they cannot be read. */
export const KITCHEN_HOURS_UNKNOWN_MESSAGE =
  "We can't confirm this outlet's opening hours right now. Please call the outlet before ordering.";

/** Shown when no schedule is configured for the outlet at all. */
export const KITCHEN_HOURS_UNCONFIGURED_MESSAGE = "Outlet hours are not configured yet.";

/**
 * Resolves the correct message for a closed outlet without inventing a time for
 * a staff close, and without promising a window the outlet never configured or
 * whose own hours exist but are unreadable (fail-closed, 2026-11-30).
 */
export function kitchenClosedMessage(
  state: Pick<KitchenHoursState, "closedByStaff" | "openLabel"> & {
    hoursInvalid?: boolean;
    hoursUnconfigured?: boolean;
  },
): string {
  if (state.closedByStaff) return KITCHEN_CLOSED_BY_STAFF_MESSAGE;
  if (state.hoursUnconfigured === true) return KITCHEN_HOURS_UNCONFIGURED_MESSAGE;
  if (state.hoursInvalid === true) return KITCHEN_HOURS_UNKNOWN_MESSAGE;
  return `We are currently closed. Kitchen opens at ${state.openLabel}.`;
}

/**
 * Minutes past midnight in IST for the given instant.
 *
 * Falls back to the device's own clock only if the runtime has no usable
 * `Intl` timezone database — a wrong-by-a-few-hours schedule is still better
 * than a crashed menu on an exotic WebView.
 */
export function istMinutesSinceMidnight(now: Date = new Date()): number {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: KITCHEN_TIME_ZONE,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(now);

    const hour = Number(parts.find((p) => p.type === "hour")?.value);
    const minute = Number(parts.find((p) => p.type === "minute")?.value);
    if (!Number.isFinite(hour) || !Number.isFinite(minute)) throw new Error("bad parts");
    return hour * 60 + minute;
  } catch {
    return now.getHours() * 60 + now.getMinutes();
  }
}

/**
 * The one pure ordering-gate resolver in the customer app. The server has its
 * own IST implementation, `isStorefrontOpen` (see the file header); this one is
 * what every customer screen gates on. Staff closes win before any hours; hours
 * are then read in store → admin_store → branch order. When no source carries
 * a schedule the outlet is CLOSED (`hoursUnconfigured`); a
 * configured-but-unreadable schedule is also CLOSED (`hoursInvalid`). No
 * window is ever invented.
 */
export function resolveOutletOpenState(docs: OutletHoursDocuments = {}): KitchenHoursState {
  const now = docs.now instanceof Date && !Number.isNaN(docs.now.getTime()) ? docs.now : new Date();
  const minutesNow = istMinutesSinceMidnight(now);

  const store = docs.store && typeof docs.store === "object" ? docs.store : null;
  const adminStore =
    docs.adminStore && typeof docs.adminStore === "object" ? docs.adminStore : null;
  const branch = docs.branch && typeof docs.branch === "object" ? docs.branch : null;

  // null = no schedule was resolved; the outlet is closed and no window is
  // claimed. `source` stays "default" to mean "no configured source was used".
  let hours: ParsedHours | null = null;
  let source: OutletHoursSource = "default";
  // A configured-but-unparseable schedule is unsafe, not a reason to let a
  // customer order on an invented window (triage decision).
  let malformedHours = false;
  let unconfiguredHours = false;

  const storeHours = parseConfiguredHours(store, "hours");
  const adminHours = parseConfiguredHours(adminStore, "hours");
  const branchHours = parseConfiguredHours(branch, "operatingHours");
  if (storeHours) {
    hours = storeHours;
    source = "store";
  } else if (adminHours) {
    hours = adminHours;
    source = "admin_store";
  } else if (branchHours) {
    hours = branchHours;
    source = "branch";
  } else {
    // Boolean() is required, not cosmetic: when `adminStore` and `branch` are
    // absent, `false || null || null` evaluates to null, and the flags would be
    // null instead of false. A strict check (and the value-equality memo) would
    // then disagree across otherwise-equal states.
    const hasBadField = Boolean(
      (store && store.hours != null) ||
      (adminStore && adminStore.hours != null) ||
      (branch && branch.operatingHours != null),
    );
    malformedHours = hasBadField;
    unconfiguredHours = !hasBadField;
    if (hasBadField) {
      logDefaultHoursOnce(
        "configured hours could not be parsed",
        "the outlet is held closed until they are fixed",
      );
    } else {
      logDefaultHoursOnce(
        "no configured hours were found",
        "the outlet is held closed until hours are configured",
      );
    }
  }

  // A POS-sourced marker is POS-owned, not a staff close (the server's
  // `staffCloseOverrideInForce` distinction): a legacy
  // `{storeStatusOverride: true, storeStatusSource: "petpooja"}` left by an
  // older POS close must not hold the outlet closed after a POS reopen set
  // `isOpen: true`. A marker with no recorded source stays a staff close.
  const closedByStaff =
    (store?.storeStatusOverride === true && store?.storeStatusSource !== "petpooja") ||
    (branch?.storeStatusOverride === true && branch?.storeStatusSource !== "petpooja") ||
    store?.isOpen === false;

  let minutesUntilOpen = 0;
  let minutesUntilClose = 0;
  let isOpen = false;
  if (hours) {
    const overnight = hours.close < hours.open;
    const scheduleOpen = overnight
      ? minutesNow >= hours.open || minutesNow < hours.close
      : minutesNow >= hours.open && minutesNow < hours.close;
    isOpen = !closedByStaff && scheduleOpen;

    if (isOpen) {
      // Same-day window: the close time is still ahead today, so it is a plain
      // subtraction. The wrap formula is only correct for an overnight window
      // whose close has not been passed yet. Using it unconditionally reported
      // 1470 minutes at 22:30 on an 11:00-23:00 schedule instead of 30
      // (independent review, 28 Nov 2026).
      minutesUntilClose = !overnight
        ? hours.close - minutesNow
        : minutesNow < hours.close
          ? hours.close - minutesNow
          : MINUTES_PER_DAY - minutesNow + hours.close;
    } else if (overnight) {
      minutesUntilOpen =
        minutesNow >= hours.close && minutesNow < hours.open
          ? hours.open - minutesNow
          : MINUTES_PER_DAY - minutesNow + hours.open;
    } else {
      // Before opening → later today. At/after close → tomorrow morning.
      minutesUntilOpen =
        minutesNow < hours.open
          ? hours.open - minutesNow
          : MINUTES_PER_DAY - minutesNow + hours.open;
    }
  }
  // Unknown (unconfigured or malformed): no window, so no countdown either.

  return {
    isOpen,
    minutesNow,
    minutesUntilOpen,
    minutesUntilClose,
    source: closedByStaff ? "staff" : source,
    openLabel: hours ? formatHourMinute(hours.open) : "",
    closeLabel: hours ? formatHourMinute(hours.close) : "",
    closedByStaff,
    hoursInvalid: malformedHours,
    hoursUnconfigured: unconfiguredHours,
  };
}

/**
 * Legacy view over {@link resolveOutletOpenState}. Callers that pass no outlet
 * documents describe an outlet with no configured schedule, so this now fails
 * closed: unconfigured hours are never treated as the nominal 11–23 window.
 */
export function getKitchenHours(now: Date = new Date()): KitchenHoursState {
  return resolveOutletOpenState({ now });
}

/** Convenience predicate over {@link getKitchenHours}. */
export function isKitchenOpen(now: Date = new Date()): boolean {
  return getKitchenHours(now).isOpen;
}
