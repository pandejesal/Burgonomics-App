/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import { toast } from "sonner";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    useNavigate: () => vi.fn(),
    createFileRoute: (path: string) => (opts: Record<string, unknown>) => ({
      ...opts,
      options: opts,
      _$path: path,
    }),
  };
});
vi.mock("@/features/auth/components/ProtectedRoute", () => ({
  ProtectedRoute: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock("@/shared/layouts/AppShell", () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock("@/shared/components/common/ConfirmDialog", () => ({
  ConfirmDialog: ({ open }: { open: boolean }) => (open ? <div>confirm</div> : null),
}));
vi.mock("@/features/addresses/components/AddressCard", () => ({
  AddressCard: ({ actionSlot }: Record<string, unknown>) => (
    <div>{actionSlot as React.ReactNode}</div>
  ),
}));
vi.mock("@/features/profile/components/AddressFormModal", () => ({
  AddressFormModal: () => null,
}));
vi.mock("@/features/addresses/state/addressStore", () => ({
  selectAddresses: (s: { items: unknown }) => s.items,
  useAddressStore: (selector: (s: { items: unknown[] }) => unknown) =>
    selector({
      items: [
        {
          id: "a1",
          label: "home",
          line1: "B-42, Sunshine Heights",
          city: "Ahmedabad",
          pincode: "380001",
          isDefault: true,
        },
        {
          id: "a2",
          label: "work",
          line1: "C-7, Office Park",
          city: "Ahmedabad",
          pincode: "380015",
          isDefault: false,
        },
      ],
    }),
}));
vi.mock("@/features/addresses/repositories/AddressRepository", () => ({
  addressRepository: { remove: vi.fn(), setDefault: vi.fn() },
}));

import { Route } from "./profile.addresses";
import { addressRepository } from "@/features/addresses/repositories/AddressRepository";

const Page = (Route as unknown as { options: { component: React.ComponentType } }).options
  .component;

async function mount() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => root.render(<Page />));
  return {
    container,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

const byLabel = (container: HTMLElement, label: string) =>
  Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
    (b) => b.getAttribute("aria-label") === label,
  );

beforeEach(() => vi.clearAllMocks());

it("gives each card's actions an address-specific accessible name", async () => {
  const { container, unmount } = await mount();
  expect(byLabel(container, "Edit: home, B-42, Sunshine Heights, Ahmedabad, 380001")).toBeTruthy();
  expect(byLabel(container, "Delete: work, C-7, Office Park, Ahmedabad, 380015")).toBeTruthy();
  expect(byLabel(container, "Set default: work, C-7, Office Park, Ahmedabad, 380015")).toBeTruthy();
  await unmount();
});

it("ignores a second set-default click while the first is in flight", async () => {
  let resolveSetDefault!: (v: unknown) => void;
  vi.mocked(addressRepository.setDefault).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveSetDefault = resolve;
      }) as never,
  );
  const { container, unmount } = await mount();
  const button = byLabel(container, "Set default: work, C-7, Office Park, Ahmedabad, 380015")!;
  await act(async () => {
    button.click();
    button.click();
  });
  expect(addressRepository.setDefault).toHaveBeenCalledTimes(1);
  expect(button.disabled).toBe(true);
  await act(async () => resolveSetDefault({ success: true, data: undefined }));
  expect(toast.success).toHaveBeenCalledWith("Default address updated");
  expect(button.disabled).toBe(false);
  await unmount();
});
