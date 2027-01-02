import * as React from "react";
import { BottomSheet } from "@/shared/components/common/BottomSheet";
import { AppButton } from "@/shared/components/common/AppButton";
import { Text } from "@/shared/components/common/Text";
import { StoreCard } from "./StoreCard";
import type { Store } from "@/features/stores/models/Store";
import { isStoreInDeliveryArea } from "@/features/stores/utils/serviceArea";
import { resolveStoreOpenState } from "@/features/stores/utils/openState";
import {
  outletConfigService,
  STORE_NOT_LINKED_CODE,
} from "@/features/stores/services/outletConfigService";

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
  // Same server source StoreCard uses: an explicit `store.acceptsOnline`
  // wins, otherwise resolve from checkout-config (cached per store).
  // STORE_NOT_LINKED means not taking online orders; a transient failure
  // stays UNKNOWN (never guessed unavailable).
  const [fetchedAcceptsOnline, setFetchedAcceptsOnline] = React.useState<{
    storeId: string;
    value: boolean | null;
  } | null>(null);
  const storeAcceptsOnlineProp = store?.acceptsOnline;
  const storeId = store?.id;
  React.useEffect(() => {
    if (!storeId || typeof storeAcceptsOnlineProp === "boolean") return;
    let cancelled = false;
    void outletConfigService.getCheckoutConfig(storeId).then((res) => {
      if (cancelled) return;
      if (res.success) {
        setFetchedAcceptsOnline({ storeId, value: res.data.acceptsOnline });
      } else if (res.error.code === STORE_NOT_LINKED_CODE) {
        setFetchedAcceptsOnline({ storeId, value: false });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [storeId, storeAcceptsOnlineProp]);

  const acceptsOnline =
    typeof storeAcceptsOnlineProp === "boolean"
      ? storeAcceptsOnlineProp
      : storeId && fetchedAcceptsOnline?.storeId === storeId
        ? fetchedAcceptsOnline.value
        : null;
  const onlineUnavailable = acceptsOnline === false;

  // Check if store is out of delivery area
  const outOfArea =
    fulfillment === "delivery" && userCoords && store
      ? !isStoreInDeliveryArea(store, userCoords.lat, userCoords.lng)
      : false;

  // Closed outlets with configured hours remain selectable for menu browsing
  // behind KitchenClosedBanner; out-of-area, unlinked/unavailable outlets
  // (`acceptsOnline === false`) and stores without a valid schedule block.
  const openState = store ? resolveStoreOpenState(store) : null;
  const hoursUnknown = Boolean(openState?.hoursUnconfigured || openState?.hoursInvalid);
  const closedNow = Boolean(openState && !openState.isOpen);
  const blocked = outOfArea || onlineUnavailable || hoursUnknown;

  const description =
    store && onlineUnavailable
      ? `${store.name} isn't taking online orders right now. Choose another store.`
      : store && closedNow
        ? `${store.name} ${hoursUnknown ? "has unavailable hours" : "is closed"} right now. Browse the menu or choose another store.`
        : "We can prep everything from your closest kitchen. You can always switch later.";

  const resolvedStore: Store | null =
    store && acceptsOnline != null ? { ...store, acceptsOnline } : store;

  return (
    <BottomSheet
      open={open}
      onOpenChange={onOpenChange}
      title={store ? nearestStoreTitle(store.name) : "Nearest store"}
      description={description}
    >
      {store && resolvedStore && (
        <div className="space-y-4">
          <StoreCard
            store={resolvedStore}
            onSelect={onConfirm}
            outOfArea={outOfArea}
            fulfillment={fulfillment}
          />
          <div className="flex flex-col gap-2">
            <AppButton
              fullWidth
              size="lg"
              onClick={() => {
                if (!blocked) onConfirm(store);
              }}
              disabled={blocked}
              aria-disabled={blocked}
            >
              {outOfArea
                ? "Outside delivery area"
                : onlineUnavailable
                  ? "Not taking online orders"
                  : hoursUnknown
                    ? "Hours unavailable"
                    : closedNow
                      ? `Browse menu (${store.name})`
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
