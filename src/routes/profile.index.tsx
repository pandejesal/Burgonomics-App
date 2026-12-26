import * as React from "react";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import {
  Pencil,
  MapPin,
  ShoppingBag,
  Heart,
  Bell,
  LifeBuoy,
  Info,
  Lock,
  FileText,
  LogOut,
  RotateCcw,
  ShieldAlert,
  Settings as SettingsIcon,
  Store,
} from "lucide-react";
import { AppShell } from "@/shared/layouts/AppShell";
import { useAuthStore, selectIsAuthenticated } from "@/features/auth/state/authStore";
import { useProfileStore, computeCompletion } from "@/features/profile/state/profileStore";
import { profileRepository } from "@/features/profile/repositories/ProfileRepository";
import { useNotificationsStore } from "@/features/notifications/state/notificationsStore";
import { ProfileHeader } from "@/features/profile/components/ProfileHeader";
import {
  ProfileMenuList,
  type ProfileMenuItem,
} from "@/features/profile/components/ProfileMenuList";
import { GuestProfilePrompt } from "@/features/profile/components/GuestProfilePrompt";
import { ConfirmDialog } from "@/shared/components/common/ConfirmDialog";
import { useHydrated } from "@/shared/hooks/useHydrated";

export const Route = createFileRoute("/profile/")({
  head: () => ({
    meta: [
      { title: "Profile — Burgonomics (100% Pure Vegetarian)" },
      {
        name: "description",
        content: "Manage your Burgonomics account, saved addresses, favourites and orders.",
      },
    ],
  }),
  component: Page,
});

function Page() {
  const hydrated = useHydrated();
  const isAuth = useAuthStore(selectIsAuthenticated);
  const authUser = useAuthStore((s) => s.user);
  const profile = useProfileStore((s) => s.profile);
  const navigate = useNavigate();
  const [confirmLogout, setConfirmLogout] = React.useState(false);
  const unreadCount = useNotificationsStore((s) => s.unreadCount);

  // Keep profile store in sync with the auth session (idempotent).
  React.useEffect(() => {
    if (isAuth && authUser) profileRepository.hydrateFromAuth(authUser);
  }, [isAuth, authUser]);

  const handleLogout = async () => {
    await useAuthStore.getState().logout();
    // Clear profile store cache
    useProfileStore.getState().clear();
    profileRepository.clearCache();
    // Favorites are intentionally not cleared here: logout() has already
    // re-scoped them to the guest scope, so clearing would erase the
    // guest rows (memory + localStorage) that re-scoping just restored.
    // The signed-in scope stays intact for the returning account.
    // Cart, store selection, fulfillment method and addresses are preserved
    void navigate({ to: "/home", replace: true });
  };

  // Render only what the repository-backed store actually holds. The store
  // is seeded from the auth session and refreshed from the backend and
  // fabricates no email, membership tier or join date — those render only
  // when a real value exists. With no profile loaded we show the honest
  // empty state below instead of inventing data.
  const activeProfile = profile;

  // Auth bootstrap is async. Treat "idle" as loading, not as guest, so a
  // signed-in customer never sees the sign-in prompt flash on Profile.
  const authStatus = useAuthStore((s) => s.status);
  if (!hydrated || authStatus === "idle") {
    return (
      <AppShell title="Profile" showTabs showTopBar>
        <p role="status" className="px-4 py-10 text-center text-sm text-text-secondary">
          Loading your profile…
        </p>
      </AppShell>
    );
  }

  // Guest — only after bootstrap says there is no session.
  if (!isAuth || !activeProfile) {
    return (
      <AppShell title="Profile" showTabs showTopBar>
        <GuestProfilePrompt />
      </AppShell>
    );
  }

  const completion = computeCompletion(activeProfile);

  const accountItems: ProfileMenuItem[] = [
    {
      id: "edit",
      label: "Edit profile",
      description: "Name, email, date of birth",
      to: "/profile/edit",
      Icon: Pencil,
    },
    {
      id: "addresses",
      label: "Saved addresses",
      description: "Home, Work and more",
      to: "/profile/addresses",
      Icon: MapPin,
    },
    {
      id: "orders",
      label: "Order history",
      description: "Track and reorder your past orders",
      to: "/orders",
      Icon: ShoppingBag,
    },
    {
      id: "favorites",
      label: "Favourites",
      description: "Your loved products and combos",
      to: "/profile/favorites",
      Icon: Heart,
    },
    {
      id: "notifications",
      label: "Notifications",
      description: "Offers and order updates",
      to: "/profile/notifications",
      Icon: Bell,
      trailing:
        unreadCount > 0 ? (
          <span className="rounded-full bg-accent px-2 py-0.5 text-sm font-semibold text-accent-foreground">
            {unreadCount}
          </span>
        ) : undefined,
    },
  ];

  // The four legal documents the stores require, kept together so a reviewer
  // (and a customer with a complaint) reaches all of them without hunting.
  const helpItems: ProfileMenuItem[] = [
    { id: "support", label: "Help & support", to: "/support", Icon: LifeBuoy },
    { id: "settings", label: "Settings", to: "/profile/settings", Icon: SettingsIcon },
    { id: "about", label: "About Burgonomics", to: "/about", Icon: Info },
    { id: "franchise", label: "Franchise enquiry", to: "/profile/franchise", Icon: Store },
    { id: "privacy", label: "Privacy policy", to: "/privacy", Icon: Lock },
    { id: "terms", label: "Terms of use", to: "/terms", Icon: FileText },
    {
      id: "refund-policy",
      label: "Refund & cancellation",
      to: "/refund-policy",
      Icon: RotateCcw,
    },
    { id: "grievance", label: "Grievance redressal", to: "/grievance", Icon: ShieldAlert },
  ];

  const dangerItems: ProfileMenuItem[] = [
    {
      id: "logout",
      label: "Log out",
      Icon: LogOut,
      danger: true,
      onClick: () => setConfirmLogout(true),
    },
  ];

  return (
    <AppShell title="Profile" showTabs showTopBar>
      <div className="mx-auto max-w-[520px] space-y-5 px-4 py-5">
        <ProfileHeader profile={activeProfile} completion={completion} />
        <ProfileMenuList title="Account" items={accountItems} />
        <ProfileMenuList title="More" items={helpItems} />
        <ProfileMenuList items={dangerItems} />
        <p className="pt-2 text-center text-sm text-text-secondary">
          Burgonomics — 100% Pure Vegetarian
        </p>
      </div>

      <ConfirmDialog
        open={confirmLogout}
        onOpenChange={setConfirmLogout}
        title="Log out of your account?"
        description="Your saved cart, address and store selection will be preserved for your next visit."
        confirmLabel="Log out"
        destructive
        onConfirm={() => void handleLogout()}
      />
    </AppShell>
  );
}
