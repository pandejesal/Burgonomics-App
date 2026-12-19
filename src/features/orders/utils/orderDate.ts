/**
 * Safe date formatting for order surfaces (W25-R1 F01).
 *
 * Order documents are unvalidated server data: `placedAt` (or a timeline
 * step timestamp) can be missing, a Firestore Timestamp object, or an
 * unparsable string from a legacy row or a persisted cache round-trip.
 *
 * `new Date("garbage").toLocaleDateString()` does NOT throw — it returns the
 * literal "Invalid Date" (or "Invalid Date, Invalid Date") — so a try/catch
 * around the formatting call never protected anything. This helper validates
 * FIRST and returns "" for anything that is not a parseable timestamp, so the
 * caller omits the date instead of printing garbage. For a valid date the
 * caller's own formatter runs unchanged, keeping every locale/option choice
 * exactly where it was.
 */
export function formatOrderTimestamp(value: unknown, format: (date: Date) => string): string {
  if (typeof value !== "string" || !value.trim()) return "";
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return "";
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return "";
  try {
    return format(date);
  } catch {
    return "";
  }
}
