import { createFileRoute, useNavigate } from "@tanstack/react-router";
import * as React from "react";
import { AppShell } from "@/shared/layouts/AppShell";
import { toast } from "@/shared/components/feedback/AppToaster";
import { useAuthStore } from "@/features/auth/state/authStore";
import { useGuestOnly } from "@/features/auth/hooks/useAuthGuard";
import { PhoneLoginForm } from "@/features/auth/components/PhoneLoginForm";
import { sanitizePhone } from "@/features/auth/utils/validators";
import { sanitizeRedirectUrl } from "@/features/auth/utils/routeUtils";
import { toUserMessage, userMessageForText } from "@/core/errors/userMessages";
import { APP } from "@/core/constants/app";

/**
 * SCR-002 Sign In. Mobile-number entry + OTP request.
 *
 * State machine (from `authStore.status`):
 *   unauthenticated → authenticating → otp_sent (nav → /auth/otp)
 *                                    → error   (inline banner)
 */
export const Route = createFileRoute("/auth/login")({
  validateSearch: (search: Record<string, unknown>) => ({
    redirect: typeof search.redirect === "string" ? search.redirect : undefined,
  }),
  head: () => ({
    meta: [
      { title: `Sign in — ${APP.name}` },
      {
        name: "description",
        content: "Sign in to Burgonomics with your Indian mobile number.",
      },
    ],
  }),
  component: LoginScreen,
});

function LoginScreen() {
  const search = Route.useSearch();
  const safeRedirect = sanitizeRedirectUrl(search.redirect);
  useGuestOnly({ redirectTo: safeRedirect });
  const navigate = useNavigate();
  const requestOtp = useAuthStore((s) => s.requestOtp);
  const status = useAuthStore((s) => s.status);
  const serverError = useAuthStore((s) => s.error);
  const clearError = useAuthStore((s) => s.clearError);

  const isBusy = status === "authenticating";

  const handlePhoneSubmit = async (phone: string) => {
    clearError();
    const sanitized = sanitizePhone(phone);
    const res = await requestOtp(sanitized, "sms");
    if (res.ok) {
      toast.success(`OTP sent via SMS to +91 ${sanitized}`);
      // Replace Login so post-OTP `replace` lands on `[prev, target]` — Back
      // from target never returns to a guest-only Login screen that bounces
      // forward again. OTP's Edit Number / no-challenge paths replace back here.
      void navigate({
        to: "/auth/otp",
        search: { redirect: search.redirect },
        replace: true,
      });
    } else {
      // P1-13: `requestOtp` failures carry raw Firebase text in `error`.
      console.error("[auth] OTP request failed");
      toast.error(toUserMessage(res));
    }
  };

  return (
    <AppShell title="Sign in" showTabs={false} showTopBar={false} consentPlacement="inline">
      <PhoneLoginForm
        onSubmit={handlePhoneSubmit}
        isSubmitting={isBusy}
        // P1-13: the store holds raw Firebase text in `error` — map it before
        // it reaches the banner (null stays null so no banner renders).
        serverError={serverError ? userMessageForText(serverError) : null}
        onClearError={clearError}
      />
    </AppShell>
  );
}
