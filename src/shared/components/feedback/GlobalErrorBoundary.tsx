/**
 * Boot-time error surface.
 *
 * W11-R1-F3: there used to be TWO `GlobalErrorBoundary` implementations, each
 * attaching its own window `error`/`unhandledrejection` listeners on top of the
 * shared browser error sink. This module now re-exports the ONE implementation
 * (`shared/components/error/GlobalErrorBoundary`) and keeps only the
 * router-free fallback the SPA boot uses: `boot.tsx` renders outside the
 * router, so the default fallback's TanStack `<Link>` cannot render there.
 */
import * as React from "react";
import { AlertTriangle, RefreshCw, RotateCcw } from "lucide-react";
import { AppButton } from "@/shared/components/common/AppButton";
import { Text } from "@/shared/components/common/Text";

export { GlobalErrorBoundary } from "@/shared/components/error/GlobalErrorBoundary";

function reloadApp() {
  window.location.reload();
}

async function resetStorageAndReload() {
  // Persistent Firestore cache lives in IndexedDB, not localStorage: clear it
  // too (terminate + clear; the navigation/reload below recreates the client).
  // Dynamic import so partial test doubles of firebase are safe.
  try {
    const mod: any = await import("@/core/config/firebase");
    const clear = mod?.clearPersistentFirestoreCache;
    if (typeof clear === "function") await clear();
  } catch {
    /* best-effort cache purge; local storage reset still runs */
  }
  try {
    window.localStorage.clear();
    window.sessionStorage.clear();
  } catch {
    /* ignore storage clear exception */
  }
  if (window.location.protocol === "file:" || window.location.pathname.includes("android_asset")) {
    window.location.hash = "/";
    window.location.reload();
  } else {
    window.location.href = "/";
  }
}

/**
 * Router-independent fallback for errors thrown before/around the router
 * mounts. The shared boundary's default fallback links through TanStack, which
 * has no context at boot.
 */
export function BootErrorFallback() {
  return (
    <div
      role="alert"
      className="flex min-h-[100dvh] w-full flex-col items-center justify-center bg-background px-6 py-12 text-center"
    >
      <div className="mx-auto flex w-full max-w-sm flex-col items-center gap-6">
        <div className="grid h-16 w-16 place-items-center rounded-2xl bg-error/10 text-error">
          <AlertTriangle className="h-8 w-8" />
        </div>

        <div className="space-y-2">
          <Text variant="headlineMedium" as="h1">
            Something went wrong
          </Text>
          <Text variant="bodyMedium" tone="secondary">
            The application encountered an unexpected state. Tap below to refresh or restore the
            app.
          </Text>
        </div>

        <div className="flex w-full flex-col gap-3 pt-2">
          <AppButton
            variant="primary"
            fullWidth
            size="lg"
            onClick={reloadApp}
            iconLeft={<RefreshCw className="h-4 w-4" />}
          >
            Reload App
          </AppButton>
          <AppButton
            variant="outlined"
            fullWidth
            size="md"
            onClick={() => void resetStorageAndReload()}
            iconLeft={<RotateCcw className="h-4 w-4" />}
          >
            Clear Cache & Reset
          </AppButton>
        </div>
      </div>
    </div>
  );
}
