import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";
import type { AppSettings, LanguagePreference, ThemePreference } from "@/features/settings/models";

/**
 * Install-global preferences: appearance/language plus the two optional-purpose
 * consent flags.
 *
 * The consent flags are DEVICE-FIRST, not device-only. A toggle writes here
 * immediately, and `SettingsRepository.update` mirrors the decision to the
 * account's append-only consent ledger (`users/{uid}/consent_events`) through
 * `recordConsentDurably`. When that account write cannot land — signed out,
 * offline, a 404 build, a retryable refusal — the decision also stays queued in
 * `burg.dpdp_consent_pending_sync`
 * (`features/settings/services/consentPending.ts`) and is replayed on the next
 * authenticated session. "Saved on this device" and "recorded on your account"
 * are therefore separate, separately-truthful claims: the switch keeps the
 * customer's choice, while the account copy may still be pending.
 *
 * Notification preferences are NOT here. They are per-account/device in
 * `notificationPrefsStore` (`burg.notifPrefs.v1.<uid>`) — writing them here
 * would let one account's consent leak to the next person who signs in on a
 * shared device.
 *
 * Storage migration: the legacy key `burg.settings` (which also held the
 * pre-account notification blob) is READ ONLY. UI prefs now live in
 * `burg.settings.ui.v1`, so existing customers keep their theme/language
 * while the legacy notification blob is never overwritten or deleted.
 */
export const LEGACY_SETTINGS_STORAGE_KEY = "burg.settings";
export const UI_SETTINGS_STORAGE_KEY = "burg.settings.ui.v1";

interface SettingsState extends AppSettings {
  update: (patch: Partial<AppSettings>) => void;
  reset: () => void;
}

const DEFAULTS: AppSettings = {
  theme: "system",
  language: "en",
  // Consent starts OFF — no analytics/ads consent before an affirmative act.
  // These are the customer's device-side choices, mirrored to the account
  // ledger on the same write and queued for retry when that write cannot land
  // (see the module doc): device-first, never device-only.
  analyticsOptIn: false,
  personalizedAdsOptIn: false,
};

/** Launch's name for the same fresh-install defaults (theme authority). */
export const DEFAULT_SETTINGS: AppSettings = DEFAULTS;

/** Canvas colours used for the native status bar / theme-color meta tag. */
export const THEME_CANVAS_COLORS = {
  light: "#FFFFFF",
  dark: "#000000",
} as const;

export type ResolvedTheme = "light" | "dark";

export const isThemePreference = isTheme;
export const isLanguagePreference = isLanguage;

/** True when every present enum field in a patch is a supported value. */
export function isValidSettingsPatch(patch: { theme?: unknown; language?: unknown }): boolean {
  if (patch.theme !== undefined && !isTheme(patch.theme)) return false;
  if (patch.language !== undefined && !isLanguage(patch.language)) return false;
  return true;
}

const memoryFallback = new Map<string, string>();

function isTheme(value: unknown): value is ThemePreference {
  return value === "system" || value === "light" || value === "dark";
}

function isLanguage(value: unknown): value is LanguagePreference {
  return value === "en" || value === "hi";
}

/**
 * Builds a zustand-compatible payload from the legacy `burg.settings` blob.
 * Reads only theme/language/consent flags; the `notifications` key is left
 * untouched in legacy storage for the per-uid migration prompt to inspect.
 */
function migrateLegacyUiPayload(): string | null {
  const storage = (() => {
    try {
      return typeof window !== "undefined" ? window.localStorage : null;
    } catch {
      return null;
    }
  })();
  if (!storage) return null;
  try {
    const raw = storage.getItem(LEGACY_SETTINGS_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    const container =
      parsed && typeof parsed === "object" && "state" in parsed
        ? (parsed as { state?: unknown }).state
        : parsed;
    if (!container || typeof container !== "object") return null;
    const state = container as Record<string, unknown>;
    return JSON.stringify({
      state: {
        theme: isTheme(state.theme) ? state.theme : DEFAULTS.theme,
        language: isLanguage(state.language) ? state.language : DEFAULTS.language,
        analyticsOptIn: state.analyticsOptIn === true,
        personalizedAdsOptIn: state.personalizedAdsOptIn === true,
      },
      version: 1,
    });
  } catch {
    return null;
  }
}

/** localStorage when available, memory otherwise; legacy read-only fallback. */
function uiSettingsStorage(): Storage {
  let browserStorage: Storage | null = null;
  try {
    browserStorage = typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    browserStorage = null;
  }
  const memoryOnly = {
    getItem: (key: string) => memoryFallback.get(key) ?? null,
    setItem: (key: string, value: string) => {
      memoryFallback.set(key, value);
    },
    removeItem: (key: string) => {
      memoryFallback.delete(key);
    },
    clear: () => {
      memoryFallback.clear();
    },
    length: memoryFallback.size,
    key: (index: number) => Array.from(memoryFallback.keys())[index] ?? null,
  } as Storage;
  return {
    getItem: (key: string) => {
      try {
        const value = browserStorage?.getItem(key) ?? null;
        if (value !== null) {
          memoryFallback.set(key, value);
          return value;
        }
      } catch {
        browserStorage = null;
      }
      return memoryFallback.get(key) ?? migrateLegacyUiPayload();
    },
    setItem: (key: string, value: string) => {
      memoryFallback.set(key, value);
      try {
        browserStorage?.setItem(key, value);
      } catch {
        // Quota/private-mode failure: keep this session's choice in memory.
        browserStorage = null;
      }
    },
    removeItem: (key: string) => {
      memoryFallback.delete(key);
      try {
        browserStorage?.removeItem(key);
      } catch {
        browserStorage = null;
      }
    },
    clear: () => {
      memoryFallback.clear();
      try {
        browserStorage?.clear();
      } catch {
        browserStorage = null;
      }
    },
    get length() {
      return browserStorage?.length ?? memoryOnly.length;
    },
    key: (index: number) => browserStorage?.key(index) ?? memoryOnly.key(index),
  };
}

export const useSettingsStore = create<SettingsState>()(
  persist(
    (set) => ({
      ...DEFAULTS,
      // Seed the pre-paint appearance so the first render already matches the
      // customer's saved choice (no light-then-dark flash).
      theme: readStoredThemePreference(),
      update: (patch) =>
        set((s) => ({
          ...s,
          ...patch,
          // Runtime guard: a stale caller or a hand-edited object cannot write
          // an unsupported enum value back into the store.
          theme: isTheme(patch.theme) ? patch.theme : s.theme,
          language: isLanguage(patch.language) ? patch.language : s.language,
        })),
      reset: () => set({ ...DEFAULTS }),
    }),
    {
      name: UI_SETTINGS_STORAGE_KEY,
      version: 1,
      storage: createJSONStorage(uiSettingsStorage),
      skipHydration: true,
      migrate: (persisted) => persisted as SettingsState,
      merge: (persisted, current) => {
        const p = (persisted ?? {}) as Partial<AppSettings>;
        return {
          ...current,
          theme: isTheme(p.theme) ? p.theme : current.theme,
          language: isLanguage(p.language) ? p.language : current.language,
          analyticsOptIn:
            typeof p.analyticsOptIn === "boolean" ? p.analyticsOptIn : current.analyticsOptIn,
          personalizedAdsOptIn:
            typeof p.personalizedAdsOptIn === "boolean"
              ? p.personalizedAdsOptIn
              : current.personalizedAdsOptIn,
        };
      },
      partialize: (s) => ({
        theme: s.theme,
        language: s.language,
        analyticsOptIn: s.analyticsOptIn,
        personalizedAdsOptIn: s.personalizedAdsOptIn,
      }),
    },
  ),
);

/**
 * Reads the persisted appearance without hydrating Zustand, so the pre-paint
 * bootstrap (index.html's inline script and `bootstrapThemeAuthority`) agrees
 * with the store. Reads the split UI key first, then the legacy `burg.settings`
 * blob (read-only migration), tolerating a bare settings object.
 */
export function readStoredThemePreference(
  storage?: Pick<Storage, "getItem"> | null,
): ThemePreference {
  if (storage === undefined) {
    try {
      storage = typeof window !== "undefined" ? window.localStorage : null;
    } catch {
      storage = null;
    }
  }
  if (!storage) return "system";
  for (const key of [UI_SETTINGS_STORAGE_KEY, LEGACY_SETTINGS_STORAGE_KEY]) {
    try {
      const raw = storage.getItem(key);
      if (!raw) continue;
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") continue;
      const state =
        "state" in parsed && parsed.state && typeof parsed.state === "object"
          ? (parsed as { state: Record<string, unknown> }).state
          : (parsed as Record<string, unknown>);
      if (isTheme(state.theme)) return state.theme;
    } catch {
      // Malformed blob: try the next key, then fall back to system.
    }
  }
  return "system";
}

export function resolveTheme(
  preference: ThemePreference,
  systemPrefersDark: boolean,
): ResolvedTheme {
  if (preference === "system") return systemPrefersDark ? "dark" : "light";
  return preference;
}

export interface SystemThemeQuery {
  readonly matches: boolean;
  addEventListener?: (type: "change", listener: (event: { matches: boolean }) => void) => void;
  removeEventListener?: (type: "change", listener: (event: { matches: boolean }) => void) => void;
}

export function readSystemPrefersDark(win: Window | null = null): boolean {
  try {
    const target = win ?? (typeof window !== "undefined" ? window : null);
    if (!target || typeof target.matchMedia !== "function") return false;
    return target.matchMedia("(prefers-color-scheme: dark)").matches;
  } catch {
    return false;
  }
}

/**
 * Applies the resolved appearance to the document. `data-theme` and
 * `color-scheme` are set alongside the Tailwind `.dark` class so native
 * controls, scrollbars and the pre-CSS canvas follow the same decision.
 */
export function applyThemeToDocument(resolved: ResolvedTheme, root?: HTMLElement): void {
  const element = root ?? (typeof document !== "undefined" ? document.documentElement : null);
  if (!element) return;
  element.classList.toggle("dark", resolved === "dark");
  element.dataset.theme = resolved;
  element.style.colorScheme = resolved;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("burg:themechange", { detail: { resolved } }));
  }
}

function syncThemeColorMeta(resolved: ResolvedTheme, doc?: Document): void {
  const target = doc ?? (typeof document !== "undefined" ? document : null);
  if (!target) return;
  const meta = target.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) meta.content = THEME_CANVAS_COLORS[resolved];
}

export function applyThemePreference(
  preference: ThemePreference,
  options: { systemPrefersDark?: boolean; root?: HTMLElement; doc?: Document } = {},
): ResolvedTheme {
  const resolved = resolveTheme(preference, options.systemPrefersDark ?? readSystemPrefersDark());
  applyThemeToDocument(resolved, options.root);
  syncThemeColorMeta(resolved, options.doc);
  return resolved;
}

export function watchSystemTheme(
  preference: ThemePreference,
  onChange: (prefersDark: boolean) => void,
  mediaQuery: SystemThemeQuery | null,
): () => void {
  if (preference !== "system" || !mediaQuery?.addEventListener) return () => undefined;
  const listener = (event: { matches: boolean }) => onChange(event.matches);
  mediaQuery.addEventListener("change", listener);
  return () => mediaQuery.removeEventListener?.("change", listener);
}

/**
 * Pre-paint entry point, called from the root route module and again after
 * rehydration. No-ops during SSR.
 */
export function bootstrapThemeAuthority(): void {
  if (typeof document === "undefined") return;
  applyThemePreference(useSettingsStore.getState().theme, {
    systemPrefersDark: readSystemPrefersDark(),
  });
}
