/**
 * SPA boot sequence (extracted from mobile-entry so the entry can catch a
 * boot-time throw — e.g. the FR-004 Firebase misconfiguration fail-fast —
 * and render ConfigErrorScreen instead of a blank white page).
 */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { RouterProvider } from "@tanstack/react-router";
import { MotionConfig } from "motion/react";

import { getRouter } from "./router";
import { bootstrapNativePlatform, registerRouterHistory } from "./shared/platform/mobileBootstrap";
import { initAppCheck } from "./core/config/firebase";

import {
  BootErrorFallback,
  GlobalErrorBoundary,
} from "./shared/components/feedback/GlobalErrorBoundary";

export function boot(rootEl: HTMLElement): void {
  const router = getRouter();

  // Hardware BACK needs the router's own history, not `window.history.length`:
  // the router knows whether there is a previous in-app entry, and HashRouter
  // cold starts used to report "can go back" with nothing to pop.
  registerRouterHistory({
    back: () => router.history.back(),
    canGoBack: () => router.history.canGoBack(),
    // go-home must be a router navigation: a raw pushState({}, ...) drops the
    // idx/key/__TSR_index fields, so the next BACK cannot pop router history.
    goHome: () => {
      void router.navigate({ to: "/home" });
    },
    // Native deep links / push taps: navigate through TanStack (hash
    // history). A raw pushState without '#' never reaches the router and
    // strands the user on Splash/Home.
    navigateTo: (path: string) => {
      void router.navigate({ to: path as never });
    },
  });

  createRoot(rootEl).render(
    <StrictMode>
      <GlobalErrorBoundary fallback={<BootErrorFallback />}>
        {/* One root setting so every motion child (cart rows, floating bar,
            product cards, sheets) honours the OS Reduce Motion preference.
            The CSS block only reaches CSS animations, not motion springs. */}
        <MotionConfig reducedMotion="user">
          <RouterProvider router={router} />
        </MotionConfig>
      </GlobalErrorBoundary>
    </StrictMode>,
  );

  // Fire-and-forget: wires splash-screen hide, status bar, keyboard resize,
  // deep links and app lifecycle when running inside a Capacitor shell.
  void bootstrapNativePlatform();

  // Web push + notification prefs are off the first-paint path: load them
  // dynamically AFTER the root render so their (Firebase/FCM) chunks never
  // block the splash-to-Home paint. Web push resumes only when permission
  // was already granted (never prompts).
  void import("./shared/platform/pushNotifications")
    .then((m) => m.initWebPush())
    .catch(() => undefined);

  // Notification preferences: hydrate per uid, retry pending saves, and
  // reconcile multi-tab writes (never prompts for permission).
  void import("./features/settings/state/notificationPrefsStore")
    .then((m) => m.initNotificationPrefsSync())
    .catch(() => undefined);

  // App Check attestation (web only; no-op without VITE_RECAPTCHA_SITE_KEY).
  void initAppCheck();
}
