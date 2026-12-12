import { useMemo, useCallback } from "react";
import { useStoreSelection } from "../state/storeStore";
import { useLocationPermission } from "./useLocationPermission";
import { haversineKm } from "../utils/distance";
import { isStoreInDeliveryArea } from "../utils/serviceArea";
import { resolveStoreOpenState } from "../utils/openState";
import type { Store } from "../models/Store";
import { useCartStore, selectHasItems } from "@/features/cart";
import { useAddressStore, selectSelectedAddress } from "@/features/addresses/state/addressStore";

export interface NearestStoreResult {
  store: Store;
  distanceKm: number;
  /** Resolved verdict: explicit `false` when closed or hours are unknown. */
  isOpen: boolean;
  closingStatusText: string;
}

/**
 * Checks if a store is currently open given its opening and closing hours string (e.g. "11:00" to "23:30" or "02:00").
 *
 * Fail-closed: hours that are missing, blank or whitespace-only are NOT a
 * reason to announce "Open Now". An unconfigured schedule used to read as open
 * and let customers order into a kitchen nobody had said was trading, so it now
 * answers closed with an honest "Hours unavailable" status.
 */
export function isStoreOpenAtTime(
  hours: { open?: string | null; close?: string | null } | null | undefined,
  currentDate: Date = new Date(),
): { isOpen: boolean; statusText: string } {
  const open = hours?.open?.trim() ?? "";
  const close = hours?.close?.trim() ?? "";
  if (!open || !close) {
    return { isOpen: false, statusText: "Hours unavailable" };
  }

  const parseTimeToMinutes = (timeStr: string): number | null => {
    // Supports "11:00", "11:00 AM", "23:30", "11:30 PM"
    const cleaned = timeStr.trim().toUpperCase();
    const isPM = cleaned.includes("PM");
    const isAM = cleaned.includes("AM");
    const timePart = cleaned.replace(/[^0-9:]/g, "");
    if (!/^\d{1,2}:\d{2}$/.test(timePart)) return null;
    const [hStr, mStr] = timePart.split(":");
    let h = parseInt(hStr, 10);
    const m = parseInt(mStr, 10);
    if (!Number.isInteger(h) || !Number.isInteger(m) || h > 23 || m > 59) return null;

    if (isPM && h < 12) h += 12;
    if (isAM && h === 12) h = 0;

    return h * 60 + m;
  };

  const openMinutes = parseTimeToMinutes(open);
  const closeMinutes = parseTimeToMinutes(close);
  // A non-empty but unreadable schedule ("abc", "lunch") must not be coerced
  // to midnight and then announce an open/closed verdict.
  if (openMinutes === null || closeMinutes === null) {
    return { isOpen: false, statusText: "Hours unavailable" };
  }
  const currentMinutes = currentDate.getHours() * 60 + currentDate.getMinutes();

  let isOpen: boolean;

  if (closeMinutes > openMinutes) {
    // Normal same-day schedule (e.g. 11:00 to 23:30)
    isOpen = currentMinutes >= openMinutes && currentMinutes < closeMinutes;
  } else {
    // Overnight schedule (e.g. 11:00 to 02:00 next day)
    isOpen = currentMinutes >= openMinutes || currentMinutes < closeMinutes;
  }

  if (isOpen) {
    const minutesUntilClose =
      closeMinutes > currentMinutes
        ? closeMinutes - currentMinutes
        : closeMinutes + 1440 - currentMinutes;

    if (minutesUntilClose <= 45) {
      return { isOpen: true, statusText: `Closes in ${minutesUntilClose} mins` };
    }
    return { isOpen: true, statusText: `Open until ${close}` };
  } else {
    return { isOpen: false, statusText: `Closed • Opens at ${open}` };
  }
}

export function useNearestStore() {
  const { stores, activeStore, setActiveStore, coords, fulfillment } = useStoreSelection();

  const permission = useLocationPermission();
  const selectedAddress = useAddressStore(selectSelectedAddress);

  // User position precedence: (a) selected delivery address with lat/lng,
  // (b) device/cached GPS, (c) null -> nothing gets ranked or blocked.
  const activeCoords = useMemo(() => {
    if (typeof selectedAddress?.lat === "number" && typeof selectedAddress?.lng === "number") {
      return { lat: selectedAddress.lat, lng: selectedAddress.lng };
    }
    return coords ?? permission.coords ?? null;
  }, [selectedAddress, coords, permission.coords]);

  const hasCartItems = useCartStore(selectHasItems);
  const cartStoreId = useCartStore((s) => s.storeId);
  const clearCart = useCartStore((s) => s.clear);

  const rankedStores: NearestStoreResult[] = useMemo(() => {
    if (!stores || stores.length === 0) return [];

    let filteredStores = stores;

    // Filter out-of-area stores when fulfillment is delivery and we have coords
    if (fulfillment === "delivery" && activeCoords) {
      filteredStores = stores.filter((store) =>
        isStoreInDeliveryArea(store, activeCoords.lat, activeCoords.lng),
      );
    }

    return filteredStores
      .map((store: Store) => {
        let distanceKm = 0;
        if (activeCoords && store.lat && store.lng) {
          distanceKm = parseFloat(
            haversineKm(
              { lat: activeCoords.lat, lng: activeCoords.lng },
              { lat: store.lat, lng: store.lng },
            ).toFixed(1),
          );
        }

        // Same resolver as the store card and checkout: staff close + store
        // hours + admin-mirror hours, interpreted in IST. The old helper used
        // the device clock and ignored a staff close.
        const openState = resolveStoreOpenState(store);
        const hoursUnknown = openState.hoursUnconfigured || openState.hoursInvalid;
        // Keep the resolver's explicit `false` (hours-unknown included):
        // overwriting it with `undefined` would erase a staff-closed
        // `isOpen: false` on the ranked store copy below.
        const isOpen = openState.isOpen;
        const statusText = hoursUnknown
          ? "Hours unavailable"
          : openState.isOpen
            ? openState.minutesUntilClose > 0 && openState.minutesUntilClose <= 45
              ? `Closes in ${openState.minutesUntilClose} mins`
              : "Open Now"
            : openState.openLabel
              ? `Closed • Opens at ${openState.openLabel}`
              : "Closed";

        return {
          store: {
            ...store,
            distanceKm: distanceKm > 0 ? distanceKm : undefined,
            isOpen,
          },
          distanceKm,
          isOpen,
          closingStatusText: statusText,
        };
      })
      .sort((a: NearestStoreResult, b: NearestStoreResult) => {
        if (activeCoords) {
          return a.distanceKm - b.distanceKm;
        }
        return a.store.name.localeCompare(b.store.name);
      });
  }, [stores, activeCoords, fulfillment]);

  // Never hand back an out-of-area store while DELIVERY is active: an empty
  // (all-filtered) ranking must resolve to null rather than a far-away kitchen.
  const activeStoreAllowed =
    !activeStore ||
    fulfillment !== "delivery" ||
    !activeCoords ||
    isStoreInDeliveryArea(activeStore, activeCoords.lat, activeCoords.lng);

  const nearestStore = rankedStores[0]?.store ?? (activeStoreAllowed ? activeStore : null);

  const switchStoreSafely = useCallback(
    async (
      targetStore: Store,
      onConfirmRequired?: (mismatchWarning: string) => Promise<boolean>,
    ) => {
      const needsCartClear = hasCartItems && cartStoreId && cartStoreId !== targetStore.id;
      if (needsCartClear) {
        const warningMessage = `Changing your active kitchen to ${targetStore.name} will reset items in your cart from your previous store. Do you wish to proceed?`;
        if (onConfirmRequired) {
          const confirmed = await onConfirmRequired(warningMessage);
          if (!confirmed) return false;
        }
      }

      // Switch FIRST: setActiveStore rejects out-of-area stores in delivery
      // mode (it toasts the reason), and a rejected switch must never cost
      // the user their cart. clear() is a plain state reset, so swapping the
      // order leaves the end state identical on success.
      setActiveStore(targetStore);
      const applied = useStoreSelection.getState().activeStore?.id === targetStore.id;
      if (!applied) return false;

      if (needsCartClear) clearCart();
      return true;
    },
    [hasCartItems, cartStoreId, clearCart, setActiveStore],
  );

  return {
    rankedStores,
    nearestStore,
    activeStore,
    userCoords: activeCoords,
    hasLocation: !!activeCoords,
    requestLocation: permission.request,
    permissionStatus: permission.status,
    switchStoreSafely,
  };
}
