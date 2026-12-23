import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  Outlet,
  Link,
  createRootRouteWithContext,
  useRouter,
  HeadContent,
  Scripts,
} from "@tanstack/react-router";
import { useEffect, type ReactNode } from "react";

import appCss from "../styles.css?url";
import { reportAppError } from "../lib/error-reporting";
import { AppToaster } from "@/shared/components/feedback/AppToaster";

import { useOnlineStatus } from "@/shared/hooks/useOnlineStatus";
import { useAuthStore } from "@/features/auth/state/authStore";
import { useCartStore } from "@/features/cart/state/cartStore";
import { useStoreSelection } from "@/features/stores/state/storeStore";
import { useAddressStore } from "@/features/addresses/state/addressStore";
import { useCheckoutStore } from "@/features/checkout/state/checkoutStore";
import { useOrdersStore } from "@/features/orders/state/ordersStore";
import { useProfileStore } from "@/features/profile/state/profileStore";
import { useFavoritesStore } from "@/features/favorites/state/favoritesStore";
import { useNotificationsStore } from "@/features/notifications/state/notificationsStore";
import {
  applyThemePreference,
  bootstrapThemeAuthority,
  readSystemPrefersDark,
  useSettingsStore,
  watchSystemTheme,
} from "@/features/settings/state/settingsStore";
import { useSearchStore } from "@/features/menu/state/searchStore";
import { profileRepository } from "@/features/profile/repositories/ProfileRepository";
import { APP } from "@/core/constants/app";
import { logger } from "@/core/logging/logger";
import { BrandMascot } from "@/shared/components/common/BrandMascot";
import { appConfig, isDev } from "@/core/config/env";
import { GlobalErrorBoundary, GlobalErrorFallback } from "@/shared/components/error";
import { attachBrowserErrorSink } from "@/shared/error/browserErrorSink";
import { RouteA11y } from "@/shared/components/common/RouteA11y";
import { getPlatform } from "@/shared/platform/platform";
import { ConsumerRouteTransition } from "@/shared/components/common/ConsumerRouteTransition";

// Apply the persisted (or system) appearance while route modules evaluate,
// before React's first paint. The root effect below owns OS-change and resume
// syncing; this call only prevents the light-then-dark hydration flash.
bootstrapThemeAuthority();

if (typeof window !== "undefined" && import.meta.env.DEV) {
  const keyId = appConfig.integrations.razorpayKeyId;
  const backend = appConfig.integrations.paymentsApiBaseUrl;

  console.info(
    `[burgonomics] Razorpay: ${keyId ? "live test key present" : "MISSING VITE_RAZORPAY_KEY_ID (simulation)"} · backend: ${backend || "MISSING VITE_PAYMENTS_API_BASE_URL (simulation)"}`,
  );
}

function NotFoundComponent() {
  const Mascot = BrandMascot;
  return (
    <div className="app-shell grid min-h-[100dvh] place-items-center px-6">
      <div className="flex flex-col items-center text-center">
        <Mascot size={140} float />
        <h1 className="type-display-large mt-4 text-primary">404</h1>
        <h2 className="type-headline-large mt-1">This page ran out of buns</h2>
        <p className="type-body-medium mt-2 text-text-secondary">
          The page you're looking for doesn't exist. Let's get you back to the good stuff.
        </p>
        <div className="mt-6">
          <Link
            to="/home"
            className="inline-flex min-h-[48px] items-center justify-center rounded-full bg-primary px-6 type-button text-primary-foreground shadow-[var(--shadow-brand)] transition-colors hover:bg-primary-hover"
          >
            Take me home
          </Link>
        </div>
      </div>
    </div>
  );
}

function ErrorComponent({ error, reset }: { error: unknown; reset: () => void }) {
  const router = useRouter();
  const err = error instanceof Error ? error : new Error(String(error));

  useEffect(() => {
    logger.error("route.error", err, { message: err.message });
    reportAppError(err, { boundary: "tanstack_root_error_component" });
  }, [err]);

  return (
    <GlobalErrorFallback
      error={err}
      resetErrorBoundary={() => {
        router.invalidate();
        reset();
      }}
      showDiagnostics={isDev()}
    />
  );
}

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      {
        name: "viewport",
        content: "width=device-width, initial-scale=1, viewport-fit=cover",
      },
      { name: "theme-color", content: "#FFFFFF" },
      { name: "color-scheme", content: "light dark" },
      { title: `${APP.name} — ${APP.tagline}` },
      {
        name: "description",
        content:
          "BURGONOMICS — The House of DAMN GOOD BURGERS!! 100% Pure Veg. Order fresh from your nearest BURGONOMICS store.",
      },
      { name: "author", content: APP.name },
      { property: "og:title", content: `${APP.name} — ${APP.tagline}` },
      {
        property: "og:description",
        content:
          "BURGONOMICS — The House of DAMN GOOD BURGERS!! 100% Pure Veg, made fresh, served fast.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
    links: [
      { rel: "stylesheet", href: appCss },
      { rel: "icon", href: "/favicon.ico", type: "image/x-icon" },
      {
        rel: "preload",
        href: "/fonts/MontserratVariable.woff2",
        as: "font",
        type: "font/woff2",
        crossOrigin: "anonymous",
      },
      {
        // Inter carries body/UI text on every screen — preload the real
        // variable file. The MonstroSolid wordmark is display-only and is
        // deliberately NOT preloaded (it competed with Inter for bandwidth).
        rel: "preload",
        href: "/fonts/InterVariable.woff2",
        as: "font",
        type: "font/woff2",
        crossOrigin: "anonymous",
      },
    ],
  }),
  shellComponent: RootShell,
  component: RootComponent,
  notFoundComponent: NotFoundComponent,
  errorComponent: ErrorComponent,
});

function RootShell({ children }: { children: ReactNode }) {
  // If we are rendering inside the SPA entry (#app), avoid rendering <html> and <body>
  // to prevent severe DOM nesting violations that break React event delegation.
  const isBrowser = typeof document !== "undefined";
  if (isBrowser && document.getElementById("app")) {
    return <>{children}</>;
  }

  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <HeadContent />
      </head>
      <body>
        {children}
        <Scripts />
      </body>
    </html>
  );
}

function RootComponent() {
  const { queryClient } = Route.useRouteContext();
  const theme = useSettingsStore((s) => s.theme);

  // Rehydrate persisted Zustand stores + bootstrap auth session on the client only.
  useEffect(() => {
    void import("@/core/network/authSetup")
      .then(({ setupHttpAuth }) => setupHttpAuth())
      .catch(() => {
        // Non-fatal: repositories fall back to unauthenticated calls.
      });
    // C10 (session 20261129): one app-lifetime auth listener, so a revoked or
    // disabled session expires in the UI instead of surviving until reload.
    void import("@/features/auth/state/sessionWatch")
      .then(({ watchAuthSession }) => watchAuthSession())
      .catch(() => {
        // Non-fatal: the HTTP layer still refuses unauthorised calls.
      });
    // The cart's authoring-uid gate needs the REAL session, not the temporary
    // null uid before async bootstrap. Rehydrating it first wiped a signed-in
    // user's persisted cart on every cold start; hydrate it once auth settles.
    // Every uid-scoped store has the same problem: before bootstrap the
    // persistence scope resolves to the GUEST key, so a signed-in cold start
    // briefly adopts the previous device user's rows (addressStore documents
    // this; orders/favorites/notifications/search share the scoping). Their
    // onAuthUidChange handlers re-scope after bootstrap anyway, so hydrating
    // them only in this finally keeps the cold-start privacy gate intact.
    void (async () => {
      try {
        await useAuthStore.getState().bootstrap();
      } finally {
        // A logout whose device-token unlink failed left a durable retry record
        // (uid + token hash + secure token copy) that NOTHING replayed: the old
        // record survived until its 7-day TTL check, which only ran on the next
        // retry - i.e. never. Replay it now that the live uid is known.
        void import("@/features/notifications/services/pendingUnlink")
          .then(({ retryPendingUnlinkOnBoot }) =>
            retryPendingUnlinkOnBoot(useAuthStore.getState().user?.id ?? null),
          )
          .catch(() => {
            // Non-fatal: the record stays for the next boot.
          });
        void useCartStore.persist.rehydrate();
        // Checkout drafts carry the same identity problem: hydrating before
        // auth settles adopts the guest legacy draft over the account's own
        // scoped draft on the first auth emit.
        void useCheckoutStore.persist.rehydrate();
        void useAddressStore.persist.rehydrate();
        void useOrdersStore.persist.rehydrate();
        void useFavoritesStore.persist.rehydrate();
        void useNotificationsStore.persist.rehydrate();
        void useSearchStore.persist.rehydrate();
        // The profile cache holds account PII (name/phone/email/DOB), so it is
        // NOT a device-level store: hydrating it before bootstrap painted the
        // previous account's identity from storage. It now follows auth like
        // every other account-scoped store.
        void useProfileStore.persist.rehydrate();
      }
    })();
    // Device-level stores hold no account rows: hydrate them immediately so
    // the selected outlet and appearance paint without waiting on secure
    // storage / the Firebase session probe.
    void useStoreSelection.persist.rehydrate();
    void useSettingsStore.persist.rehydrate();
  }, []);

  // Single theme authority: re-apply after rehydration, follow OS changes while
  // the preference is "system", and re-assert on bfcache restore / app resume.
  useEffect(() => {
    const mediaQuery =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-color-scheme: dark)")
        : null;

    const syncTheme = () => {
      applyThemePreference(theme, {
        systemPrefersDark: mediaQuery?.matches ?? readSystemPrefersDark(),
      });
    };

    syncTheme();
    const stopWatchingSystemTheme = watchSystemTheme(theme, syncTheme, mediaQuery);

    const syncWhenVisible = () => {
      if (window.document.visibilityState === "visible") syncTheme();
    };
    const syncOnPageShow = () => syncTheme();

    window.document.addEventListener("visibilitychange", syncWhenVisible);
    window.addEventListener("pageshow", syncOnPageShow);

    return () => {
      stopWatchingSystemTheme();
      window.document.removeEventListener("visibilitychange", syncWhenVisible);
      window.removeEventListener("pageshow", syncOnPageShow);
    };
  }, [theme]);

  // Sync active platform class (supports ?platform=ios simulation)
  useEffect(() => {
    const root = window.document.documentElement;
    const currentPlatform = getPlatform();
    root.classList.remove("platform-ios", "platform-android", "platform-web");
    root.classList.add(`platform-${currentPlatform}`);
  }, []);

  // Keep the profile cache in sync with the auth session.
  useEffect(() => {
    return useAuthStore.subscribe((state, prev) => {
      if (state.user?.id !== prev.user?.id) {
        profileRepository.hydrateFromAuth(state.user);
      }
    });
  }, []);

  // Forward unhandled promise rejections + window errors to the report sink
  // with the current route path so async failures are never silently lost.
  // The shared sink beacons a redacted code + route template only.
  useEffect(() => {
    if (typeof window === "undefined") return;
    return attachBrowserErrorSink(() => window.location.pathname);
  }, []);

  useOnlineStatus();

  return (
    <GlobalErrorBoundary>
      {/* First in tab order on every screen: skip link + route-change focus. */}
      <RouteA11y />
      <QueryClientProvider client={queryClient}>
        <ConsumerRouteTransition>
          <Outlet />
        </ConsumerRouteTransition>
        <AppToaster />
      </QueryClientProvider>
    </GlobalErrorBoundary>
  );
}
