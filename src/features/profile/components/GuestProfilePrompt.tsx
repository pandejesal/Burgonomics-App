import { Link } from "@tanstack/react-router";
import { Gift, MapPin, Heart, ShieldCheck, Sparkles } from "lucide-react";
import { AppCard } from "@/shared/components/common/AppCard";
import { Text } from "@/shared/components/common/Text";
import { APP } from "@/core/constants/app";

const BENEFITS = [
  { Icon: MapPin, label: "Save your favourite addresses" },
  { Icon: Heart, label: "Bookmark loved products & combos" },
  { Icon: Gift, label: "Member offers" },
  { Icon: ShieldCheck, label: "Faster, secure checkout" },
];

/**
 * Guest onboarding surface — shown on /profile when unauthenticated.
 * Encourages sign-in without gating browse.
 */
export function GuestProfilePrompt() {
  return (
    <div className="mx-auto max-w-[520px] space-y-8 px-4 py-8">
      <div className="text-center">
        <div className="mx-auto mb-5 grid h-16 w-16 place-items-center rounded-full bg-primary/10 text-primary">
          <Sparkles className="h-7 w-7" aria-hidden />
        </div>
        <Text as="h1" variant="headlineLarge" className="tracking-tight">
          Welcome to {APP.name}
        </Text>
        <Text
          variant="bodyMedium"
          tone="secondary"
          className="mx-auto mt-3 w-11/12 max-w-[320px] leading-relaxed"
        >
          Sign in with your mobile number to save favourites and addresses on this device and track
          your orders.
        </Text>
      </div>

      <AppCard elevation="low" padded>
        <ul className="space-y-5">
          {BENEFITS.map(({ Icon, label }) => (
            <li key={label} className="flex items-center gap-4">
              <div className="grid h-10 w-10 flex-none place-items-center rounded-full bg-primary/10 text-primary">
                <Icon className="h-5 w-5" aria-hidden />
              </div>
              <Text variant="bodyLarge" className="font-medium text-text-secondary">
                {label}
              </Text>
            </li>
          ))}
        </ul>
      </AppCard>

      <div className="space-y-4">
        <Link
          to="/auth/login"
          search={{ redirect: "/profile" }}
          className="flex min-h-14 w-full items-center justify-center rounded-full bg-primary px-5 text-base font-semibold text-primary-foreground shadow-md transition-colors hover:bg-primary-hover active:scale-[0.98]"
        >
          Continue with mobile number
        </Link>
        <Text
          variant="caption"
          tone="secondary"
          className="flex flex-wrap items-center justify-center gap-x-1 text-center leading-relaxed"
        >
          <span>By continuing, you agree to our</span>
          <Link
            to="/terms"
            className="inline-flex min-h-11 items-center px-1 font-medium text-primary underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            Terms
          </Link>
          <span>and</span>
          <span className="inline-flex items-center">
            <Link
              to="/privacy"
              className="inline-flex min-h-11 items-center px-1 font-medium text-primary underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              Privacy Policy
            </Link>
            <span>.</span>
          </span>
        </Text>
      </div>
    </div>
  );
}
