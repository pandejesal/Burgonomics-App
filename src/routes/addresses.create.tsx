import * as React from "react";
import { createFileRoute, useNavigate, useSearch } from "@tanstack/react-router";
import { AppShell } from "@/shared/layouts/AppShell";
import { AddressForm } from "@/features/addresses/components/AddressForm";
import { ProtectedRoute } from "@/features/auth/components/ProtectedRoute";
import { useAddressStore, selectAddresses } from "@/features/addresses/state/addressStore";
import { toast } from "sonner";
import type { Address } from "@/features/addresses/models";
import { sanitizeRedirectUrl } from "@/features/auth/utils/routeUtils";

export const Route = createFileRoute("/addresses/create")({
  validateSearch: (search: Record<string, unknown>): { editId?: string; returnTo?: string } => {
    return {
      editId: typeof search.editId === "string" ? search.editId : undefined,
      returnTo: typeof search.returnTo === "string" ? search.returnTo : undefined,
    };
  },
  head: () => ({
    meta: [
      { title: "Delivery Address — Burgonomics" },
      { name: "description", content: "Enter your delivery address for Burgonomics order." },
    ],
  }),
  component: AddressCreatePage,
});

function AddressCreatePage() {
  return (
    <ProtectedRoute>
      <AddressCreateBody />
    </ProtectedRoute>
  );
}

function AddressCreateBody() {
  const navigate = useNavigate();
  const search = useSearch({ from: "/addresses/create" });
  const addresses = useAddressStore(selectAddresses);
  const select = useAddressStore((s) => s.select);

  const initialAddress = React.useMemo(() => {
    if (!search.editId) return undefined;
    return addresses.find((a) => a.id === search.editId);
  }, [addresses, search.editId]);

  // `returnTo` is attacker-controllable (deep link): sanitize it like every
  // other redirect, and never navigate back onto this very screen (save /
  // cancel would loop the customer onto the form they just completed).
  const sanitizedReturn = sanitizeRedirectUrl(search.returnTo, "/checkout");
  const returnPath = sanitizedReturn.split(/[?#]/)[0];
  const returnTarget = returnPath === "/addresses/create" ? "/checkout" : sanitizedReturn;

  const handleSaved = (saved: Address | { id: string }) => {
    select(saved.id);
    toast.success(initialAddress ? "Address updated successfully" : "Address saved successfully");
    void navigate({ to: returnTarget as any });
  };

  const handleCancel = () => {
    void navigate({ to: returnTarget as any });
  };

  return (
    <AppShell
      title={initialAddress ? "Edit address" : "Add address"}
      backTo={returnTarget}
      showTabs={false}
      showTopBar
    >
      <div className="mx-auto max-w-[560px] px-4 py-4">
        <AddressForm initial={initialAddress} onSaved={handleSaved} onCancel={handleCancel} />
      </div>
    </AppShell>
  );
}
