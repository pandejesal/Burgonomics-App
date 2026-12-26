import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { ProtectedRoute } from "@/features/auth/components/ProtectedRoute";
import { AppShell } from "@/shared/layouts/AppShell";
import { FranchiseLeadForm } from "@/features/franchise/components/FranchiseLeadForm";
import { useProfileStore } from "@/features/profile/state/profileStore";
import { useAuthStore } from "@/features/auth/state/authStore";

export const Route = createFileRoute("/profile/franchise")({
  head: () => ({
    meta: [
      { title: "Franchise enquiry — Burgonomics" },
      { name: "description", content: "Submit a Burgonomics franchise enquiry." },
    ],
  }),
  component: Page,
});

function Page() {
  return (
    <ProtectedRoute>
      <Body />
    </ProtectedRoute>
  );
}

function Body() {
  const profile = useProfileStore((s) => s.profile);
  const authUser = useAuthStore((s) => s.user);
  const navigate = useNavigate();

  return (
    <AppShell title="Franchise enquiry" backTo="/profile" showTabs={false} showTopBar>
      <div className="mx-auto max-w-[520px] px-4 py-4">
        <FranchiseLeadForm
          initialName={profile?.fullName || authUser?.name || ""}
          initialPhone={profile?.phone || authUser?.phone || ""}
          onDone={() => void navigate({ to: "/profile" })}
        />
      </div>
    </AppShell>
  );
}
