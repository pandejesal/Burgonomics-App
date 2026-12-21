import { sanitizeRedirectUrl } from "@/features/auth/utils/routeUtils";

/**
 * Banner CTAs are Firestore strings rendered into a real `<a href>` and passed
 * to TanStack's navigate({ to }). Restrict them to safe in-app paths, then to
 * the promo surfaces the home carousel is allowed to link to. Untrusted or
 * unexpected values fall back to the menu instead of leaving the app or
 * opening a non-http scheme in a new tab.
 */
const ALLOWED_BANNER_CTA_PREFIXES = ["/menu", "/offers"] as const;

export function safeBannerCtaHref(raw: string | undefined | null): string {
  const sanitized = sanitizeRedirectUrl(raw, "");
  if (!sanitized) return "/menu";
  const pathname = sanitized.split(/[?#]/)[0] ?? "";
  const normalized = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  const allowed = ALLOWED_BANNER_CTA_PREFIXES.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`),
  );
  return allowed ? sanitized : "/menu";
}
