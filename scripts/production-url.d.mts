/**
 * Types for the shared production API URL predicate in production-url.mjs.
 * The implementation stays plain ESM so the .mjs native CLI can import it
 * directly; this declaration lets the TypeScript release guard import it too.
 */
export function isProductionApiUrl(value: string | null | undefined): boolean;
