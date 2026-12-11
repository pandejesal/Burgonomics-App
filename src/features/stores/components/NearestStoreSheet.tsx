import * as React from "react";
import { BottomSheet } from "@/shared/components/common/BottomSheet";
import { AppButton } from "@/shared/components/common/AppButton";
import { Text } from "@/shared/components/common/Text";
import { StoreCard } from "./StoreCard";
import type { Store } from "@/features/stores/models/Store";
import { isStoreInDeliveryArea } from "@/features/stores/utils/serviceArea";
import { resolveStoreOpenState } from "@/features/stores/utils/openState";

interface NearestStoreSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  store: Store | null;
  onConfirm: (store: Store) => void;
  onChoose: () => void;
  /** Current fulfillment mode for delivery area checking */
  fulfillment?: "delivery" | "takeaway" | "dinein" | null;
  /** User coordinates for delivery area checking */
  userCoords?: { lat: number; lng: number } | null;
}

/** Store names already carry the brand ("Burgonomics DEMO"), so never prefix it twice. */
export function nearestStoreTitle(storeName: string): string {
  const name = storeName.trim();
  return /^burgonomics\b/i.test(name) ? `You're near ${name}` : `You're near Burgonomics ${name}`;
}

export function NearestStoreSheet({
  open,
  onOpenChange,
  store,
  onConfirm,
  onChoose,
  fulfillment,
  userCoords,
}: NearestStoreSheetProps) {
  // Check if store is out of delivery area
  const outOfArea =
    fulfillment === "delivery" && userCoords && store
      ? !isStoreInDeliveryArea(store, userCoords.lat, userCoords.lng)
      : false;

  // "We can prep everything" is only true while the outlet is actually taking
  // orders. The sheet used to promise it for a closed/unlinked outlet, one tap
  // before checkout refused the basket.
  const openState = store ? resolveStoreOpenState(store) : null;
  const hoursUnknown = Boolean(openState?.hoursUnconfigured || openState?.hoursInvalid);
  const notTakingOrders = store?.acceptsOnline === false || hoursUnknown;
  const closedNow = Boolean(openState && !openState.isOpen) || store?.isOpen === false;
  const description =
    store && (notTakingOrders || closedNow)
      ? `${store.name} ${notTakingOrders ? "isn't taking online orders" : "is closed"} right now. Browse the menu or choose another store.`
      : "We can prep everything from your closest kitchen. You can always switch later.";

  return (
    <BottomSheet
      open={open}
      onOpenChange={onOpenChange}
      title={store ? nearestStoreTitle(store.name) : "Nearest store"}
      description={description}
    >
      {store && (
        <div className="space-y-4">
          <StoreCard
            store={store}
            onSelect={onConfirm}
            outOfArea={outOfArea}
            fulfillment={fulfillment}
          />
          <div className="flex flex-col gap-2">
            <AppButton
              fullWidth
              size="lg"
              onClick={() => onConfirm(store)}
              disabled={outOfArea || notTakingOrders || closedNow}
              aria-disabled={outOfArea || notTakingOrders || closedNow}
            >
              {outOfArea
                ? "Outside delivery area"
                : notTakingOrders
                  ? "Not taking online orders"
                  : closedNow
                    ? "Closed right now"
                    : `Continue with ${store.name}`}
            </AppButton>
            <AppButton variant="ghost" fullWidth onClick={onChoose}>
              Choose another store
            </AppButton>
          </div>
          <Text variant="caption" tone="secondary" className="text-center">
            Selection is saved on this device.
          </Text>
        </div>
      )}
    </BottomSheet>
  );
}
