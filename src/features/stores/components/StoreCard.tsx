import * as React from "react";
import { resolveStoreOpenState } from "@/features/stores/utils/openState";
import {
  MapPin,
  Clock,
  Bike,
  Copy,
  Share2,
  Map,
  Check,
  Phone,
  Navigation,
  Info,
  ChevronRight,
  Store as StoreIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { isSafeTelNumber } from "@/shared/utils/urlSafety";
import { AppBadge } from "@/shared/components/common/AppBadge";
import { Text } from "@/shared/components/common/Text";
import { BottomSheet } from "@/shared/components/common/BottomSheet";
import type { Store } from "@/features/stores/models/Store";
import { formatDistance } from "@/features/stores/utils/distance";
import {
  MAX_PICKUP_DISTANCE_KM,
  OUT_OF_AREA_MESSAGE,
  PICKUP_TOO_FAR_MESSAGE,
} from "@/features/stores/utils/serviceArea";
import {
  getPermanentMapUrl,
  openDirections,
  openGoogleMapsUrl,
} from "@/features/stores/utils/navigation";
import { useStoreSelection, resolveDeliveryCoords } from "@/features/stores/state/storeStore";
import { toast } from "sonner";
import { HapticService } from "@/core/services/haptics";
import {
  outletConfigService,
  STORE_NOT_LINKED_CODE,
} from "@/features/stores/services/outletConfigService";

interface StoreCardProps {
  store: Store;
  selected?: boolean;
  onSelect?: (store: Store) => void;
  className?: string;
  /** Whether the store is outside the user's delivery area. Disables selection for delivery mode. */
  outOfArea?: boolean;
  /** Current fulfillment mode - used to conditionally disable out-of-area stores only for delivery */
  fulfillment?: "delivery" | "takeaway" | "dinein" | null;
}

export function StoreCard({
  store,
  selected,
  onSelect,
  className,
  outOfArea,
  fulfillment,
}: StoreCardProps) {
  const [showDetail, setShowDetail] = React.useState(false);
  const [copied, setCopied] = React.useState(false);

  // Online-acceptance is a live server fact (checkout-config), never inferred
  // from an outlet id. An explicit `store.acceptsOnline` (e.g. a test fixture
  // or a row already enriched by a caller) wins; otherwise this card resolves
  // it from the endpoint (cached per store for the session). A STORE_NOT_LINKED
  // answer means the outlet is not taking online orders; a transient failure
  // (503/network) leaves the state UNKNOWN — no unavailable badge is guessed.
  const [fetchedAcceptsOnline, setFetchedAcceptsOnline] = React.useState<{
    storeId: string;
    value: boolean | null;
  } | null>(null);
  const storeAcceptsOnlineProp = store.acceptsOnline;
  React.useEffect(() => {
    if (typeof storeAcceptsOnlineProp === "boolean") return;
    let cancelled = false;
    void outletConfigService.getCheckoutConfig(store.id).then((res) => {
      if (cancelled) return;
      if (res.success) {
        setFetchedAcceptsOnline({ storeId: store.id, value: res.data.acceptsOnline });
      } else if (res.error.code === STORE_NOT_LINKED_CODE) {
        setFetchedAcceptsOnline({ storeId: store.id, value: false });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [store.id, storeAcceptsOnlineProp]);
  const acceptsOnline =
    typeof storeAcceptsOnlineProp === "boolean"
      ? storeAcceptsOnlineProp
      : fetchedAcceptsOnline?.storeId === store.id
        ? fetchedAcceptsOnline.value
        : null;
  const onlineUnavailable = acceptsOnline === false;

  const openState = React.useMemo(() => resolveStoreOpenState(store), [store]);
  const hoursUnknown = openState.hoursUnconfigured || openState.hoursInvalid;

  // A closed store with CONFIGURED hours stays selectable so customers can
  // browse Home/Menu behind KitchenClosedBanner while Cart/Checkout keep
  // ordering gated. Unlinked/non-accepting outlets (`acceptsOnline === false`)
  // and stores whose hours are unconfigured/invalid remain blocked so legacy
  // outlets without a schedule are never opened for ordering by accident.
  // Out-of-area delivery and >25km pickup are blocked separately below.
  const availabilityBlocked = onlineUnavailable || hoursUnknown;
  const blockedReason = onlineUnavailable
    ? "isn't taking online orders right now"
    : "has unavailable hours right now";

  // Derived from the resolver (store hours → admin_stores mirror hours), not
  // raw `store.hours`, so an admin-mirror-only outlet reports the same
  // closing-soon/open verdict in the detail sheet as on the card.
  const closingSoon =
    openState.isOpen &&
    !onlineUnavailable &&
    openState.minutesUntilClose > 0 &&
    openState.minutesUntilClose <= 60;

  const openLabel = onlineUnavailable
    ? "Not taking online orders"
    : hoursUnknown
      ? "Hours unavailable"
      : openState.isOpen
        ? openState.closeLabel
          ? `Open now, closes at ${openState.closeLabel}`
          : "Open now"
        : "Closed";

  // Distance is unknown unless finite and non-negative: undefined, NaN,
  // Infinity (invalid coords) and negatives must never render "— away" or
  // "-2.0 km" (formatDistance alone maps non-finite values to "—").
  const usableDistanceKm =
    typeof store.distanceKm === "number" &&
    Number.isFinite(store.distanceKm) &&
    store.distanceKm >= 0
      ? store.distanceKm
      : undefined;

  const label = `${store.name}${store.area ? `, ${store.area}` : ""}. ${openLabel}. ${
    onlineUnavailable ? "Online ordering unavailable. " : ""
  }${store.prepEtaMinutes != null ? `Prep time about ${store.prepEtaMinutes} minutes. ` : ""}${
    store.etaMinutes != null ? `Delivery ETA ${store.etaMinutes} minutes. ` : ""
  }${usableDistanceKm !== undefined ? `${formatDistance(usableDistanceKm)} away.` : "Distance unknown."}`;

  // Determine if store should be disabled for delivery or far away takeaway/dinein
  const isDeliveryDisabled = outOfArea && fulfillment === "delivery";
  const isPickupTooFar =
    usableDistanceKm !== undefined &&
    usableDistanceKm > MAX_PICKUP_DISTANCE_KM &&
    (fulfillment === "takeaway" || fulfillment === "dinein");
  const isSelectionDisabled = isDeliveryDisabled || isPickupTooFar || availabilityBlocked;

  /** Blocked taps still answer with the reason instead of doing nothing. */
  const explainOutOfArea = () => {
    void HapticService.impact("medium");
    toast.error(OUT_OF_AREA_MESSAGE);
  };

  const explainTooFar = () => {
    void HapticService.impact("medium");
    toast.error(
      `${store.name} is ${Math.round(usableDistanceKm!)} km away. Takeaway and Dine-In are restricted to nearby branches (< ${MAX_PICKUP_DISTANCE_KM} km).`,
    );
  };

  /**
   * The single selection gate shared by the main row, the chevron and the
   * detail CTA. Returns true only when the store was actually selected.
   */
  const handleSelect = (): boolean => {
    if (isDeliveryDisabled) {
      explainOutOfArea();
      return false;
    }
    if (isPickupTooFar) {
      explainTooFar();
      return false;
    }
    if (availabilityBlocked) {
      void HapticService.impact("medium");
      toast.error(`${store.name} ${blockedReason}.`);
      return false;
    }
    void HapticService.impact("light");
    onSelect?.(store);
    return true;
  };

  const handleOpenInMaps = (e?: React.MouseEvent) => {
    e?.stopPropagation();
    const url = getPermanentMapUrl(store.lat, store.lng);
    openGoogleMapsUrl(url);
  };

  /**
   * Route start for the Directions flow, resolved on click so it can never
   * be stale: (a) selected delivery address coordinates, (b) device coords
   * held by the store store, (c) the cached GPS fix. null → Google Maps
   * falls back to the device's current location on its own.
   */
  const resolveDirectionsOrigin = (): { lat: number; lng: number } | null =>
    resolveDeliveryCoords(useStoreSelection.getState().coords);

  const handleNavigate = (e?: React.MouseEvent) => {
    e?.stopPropagation();
    const origin = resolveDirectionsOrigin();
    openDirections(store.name, store.lat, store.lng, origin?.lat, origin?.lng);
  };

  // Loop 19/120: directory phones are staff-entered — dial only sane shapes.
  // The call action is a real <a href="tel:…"> (like RiderContactCard):
  // window.open('tel:…') opens a blank popup/tab on Android WebViews.
  const safeStorePhone = store.phone && isSafeTelNumber(store.phone) ? store.phone : undefined;
  const handleCall = (e?: React.MouseEvent) => {
    e?.stopPropagation();
    if (!safeStorePhone) {
      toast.error("Phone number not available for this store");
    }
  };

  const handleCopyAddress = async (e?: React.MouseEvent) => {
    e?.stopPropagation();
    try {
      await navigator.clipboard.writeText(store.address);
      setCopied(true);
      toast.success("Address copied!");
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      toast.error("Could not copy address");
    }
  };

  const handleShare = async (e?: React.MouseEvent) => {
    e?.stopPropagation();
    const shareText = `Burgonomics Kitchen - ${store.name}\nAddress: ${store.address}\nPhone: ${store.phone}`;
    if (navigator.share) {
      try {
        await navigator.share({
          title: `Burgonomics ${store.name}`,
          text: shareText,
          url: window.location.origin,
        });
      } catch (err) {
        // Ignored cancellation
      }
    } else {
      try {
        await navigator.clipboard.writeText(`${shareText}\n${window.location.origin}`);
        toast.success("Details copied to clipboard to share!");
      } catch (err) {
        toast.error("Could not copy details");
      }
    }
  };

  return (
    <>
      <div
        className={cn(
          "w-full rounded-[var(--radius-medium)] border bg-surface transition-all duration-150 relative overflow-hidden",
          selected
            ? "border-primary bg-surface shadow-sm ring-2 ring-primary/20"
            : "border-divider bg-surface hover:border-primary/40 hover:bg-bg-secondary/40 shadow-none",
          outOfArea && "opacity-50",
          className,
        )}
      >
        <div className="flex items-center justify-between px-3 py-2.5 gap-2">
          {/* Main Tappable Row Area */}
          <button
            type="button"
            onClick={() => handleSelect()}
            aria-label={label}
            aria-pressed={selected || undefined}
            aria-disabled={isSelectionDisabled}
            className={cn(
              "flex items-center gap-2 min-w-0 flex-1 text-left cursor-pointer rounded-[inherit] focus:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-inset select-none active:opacity-80",
              isSelectionDisabled && "cursor-not-allowed opacity-60",
            )}
          >
            {/* 36px Circular Store Initial / Icon */}
            <div className="h-9 w-9 shrink-0 rounded-full bg-primary/10 border border-primary/20 flex items-center justify-center text-primary font-bold text-sm shadow-xs">
              {store.name.trim().charAt(0) || "B"}
            </div>

            {/* 2-line Content */}
            <div className="min-w-0 flex-1">
              {/* Line 1: Store Name */}
              <div className="flex items-center gap-1.5 min-w-0">
                <Text
                  as="span"
                  variant="titleMedium"
                  className={cn(
                    // Outlet names are how a customer tells two nearby branches
                    // apart, so they wrap to two lines instead of truncating.
                    "line-clamp-2 min-w-0 break-words font-bold text-[14px] leading-tight tracking-tight",
                    outOfArea || isPickupTooFar ? "text-text-secondary" : "text-text-primary",
                  )}
                >
                  {store.name}
                </Text>
                {outOfArea && (
                  <AppBadge tone="error" className="text-[10px] px-1.5 py-0 shrink-0 font-semibold">
                    Outside delivery area
                    {usableDistanceKm !== undefined
                      ? ` · ${formatDistance(usableDistanceKm)} away`
                      : ""}
                  </AppBadge>
                )}
                {!outOfArea && isPickupTooFar && (
                  <AppBadge tone="error" className="text-[10px] px-1.5 py-0 shrink-0 font-semibold">
                    Too far (&gt;25 km)
                  </AppBadge>
                )}
              </div>

              {/* Line 2: Badges · Distance · prep time / real delivery ETA */}
              <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-1 min-w-0 text-text-secondary text-xs">
                <AppBadge
                  tone={
                    !onlineUnavailable && !hoursUnknown && openState.isOpen ? "success" : "neutral"
                  }
                  className="text-[10px] px-1.5 py-0 shrink-0 font-semibold"
                >
                  {onlineUnavailable
                    ? "Not taking orders"
                    : hoursUnknown
                      ? "Hours unavailable"
                      : openState.isOpen
                        ? closingSoon
                          ? "Closes Soon"
                          : "Open"
                        : "Closed"}
                </AppBadge>
                {onlineUnavailable && (
                  <AppBadge
                    tone="neutral"
                    className="text-[10px] px-1.5 py-0 shrink-0 font-semibold"
                  >
                    Online ordering unavailable
                  </AppBadge>
                )}
                {selected && (
                  <span className="inline-flex items-center gap-0.5 rounded-full bg-accent/15 border border-accent/30 px-1.5 py-0 text-[10px] font-bold text-accent-text shrink-0">
                    <Check className="h-3 w-3" /> Selected
                  </span>
                )}
                {usableDistanceKm !== undefined && (
                  <>
                    <span>·</span>
                    <span className="font-semibold text-accent-text whitespace-nowrap">
                      {formatDistance(usableDistanceKm)}
                    </span>
                  </>
                )}
                {store.prepEtaMinutes != null && (
                  <span className="hidden whitespace-nowrap text-text-secondary min-[400px]:inline">
                    · Prep {store.prepEtaMinutes} min
                  </span>
                )}
                {store.supports.delivery && store.etaMinutes != null && (
                  <span className="hidden whitespace-nowrap text-text-secondary min-[400px]:inline">
                    · Delivery ETA {store.etaMinutes} min
                  </span>
                )}
              </div>
            </div>
          </button>

          {/* Right-side Actions: Info button & Chevron */}
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                void HapticService.impact("light");
                setShowDetail(true);
              }}
              title="Store info & actions"
              aria-label={`View info and actions for ${store.name}`}
              className="relative flex h-8 w-8 items-center justify-center rounded-full text-text-secondary hover:bg-bg-secondary hover:text-primary transition-colors cursor-pointer after:absolute after:-inset-2 after:content-['']"
            >
              <Info className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => handleSelect()}
              aria-label={`Select ${store.name}`}
              aria-disabled={isSelectionDisabled}
              className={cn(
                "relative flex h-8 w-8 items-center justify-center text-text-secondary/50 cursor-pointer after:absolute after:-inset-1.5 after:content-['']",
                isSelectionDisabled && "cursor-not-allowed opacity-40",
              )}
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>
        </div>
      </div>

      {/* Store Detail Bottom Sheet */}
      <BottomSheet
        open={showDetail}
        onOpenChange={setShowDetail}
        title={store.name}
        description={store.area}
      >
        <div className="space-y-4 pt-1 pb-4">
          {onlineUnavailable && (
            <div
              role="note"
              className="rounded-[var(--radius-medium)] border border-warning/40 bg-warning/10 p-3 text-xs font-medium text-text-primary"
            >
              This outlet isn't taking online orders right now. You can still browse the menu, but
              checkout will be unavailable until it starts accepting online orders again.
            </div>
          )}
          {/* Address info */}
          <div className="rounded-[var(--radius-medium)] bg-bg-secondary p-3.5 flex items-start gap-3">
            <MapPin className="h-5 w-5 text-primary shrink-0 mt-0.5" aria-hidden />
            <div className="min-w-0 flex-1">
              <Text variant="caption" tone="secondary" className="font-medium">
                Store Address
              </Text>
              <Text variant="bodyMedium" className="mt-0.5 text-text-primary">
                {store.address}
              </Text>
            </div>
          </div>

          {/* Timing & Fulfillment badges */}
          <div className="grid grid-cols-2 gap-2">
            <div className="rounded-[var(--radius-medium)] border border-divider p-3">
              <div className="flex items-center gap-1.5 text-text-secondary text-xs">
                <Clock className="h-3.5 w-3.5" />
                <span>Operating Hours</span>
              </div>
              <p className="mt-1 text-sm font-semibold text-text-primary">
                {/* Resolved hours incl. admin_stores mirror — raw `store.hours`
                    alone would claim "unavailable" for a mirror-only outlet
                    the resolver just reported open/closed. */}
                {openState.openLabel && openState.closeLabel
                  ? `${openState.openLabel} - ${openState.closeLabel}`
                  : "Opening hours unavailable"}
              </p>
              <p className="mt-0.5 text-xs text-text-secondary">
                {onlineUnavailable
                  ? "Not taking online orders"
                  : hoursUnknown
                    ? "Hours unavailable"
                    : openState.isOpen
                      ? closingSoon
                        ? "Closing soon"
                        : "Open now"
                      : "Currently closed"}
              </p>
            </div>

            <div className="rounded-[var(--radius-medium)] border border-divider p-3">
              <div className="flex items-center gap-1.5 text-text-secondary text-xs">
                <Bike className="h-3.5 w-3.5" />
                <span>Delivery Details</span>
              </div>
              <p className="mt-1 text-sm font-semibold text-text-primary">
                {store.etaMinutes != null
                  ? `~${store.etaMinutes} mins`
                  : "Delivery ETA unavailable"}
              </p>
              <p className="mt-0.5 text-xs text-text-secondary">
                {store.prepEtaMinutes != null
                  ? `Prep time ~${store.prepEtaMinutes} min`
                  : "Prep time unavailable"}
              </p>
              <p className="mt-0.5 text-xs text-text-secondary">
                {store.deliveryRadiusKm != null
                  ? `Radius: ${store.deliveryRadiusKm.toFixed(1)} km${usableDistanceKm !== undefined ? ` (${formatDistance(usableDistanceKm)} away)` : ""}`
                  : usableDistanceKm !== undefined
                    ? `${formatDistance(usableDistanceKm)} away`
                    : "Delivery zone not listed"}
              </p>
            </div>
          </div>

          {/* Fulfillment options */}
          <div className="flex flex-wrap gap-1.5">
            {store.supports.delivery && (
              <AppBadge tone="success" className="px-2 py-0.5 text-xs font-semibold">
                Delivery available
              </AppBadge>
            )}
            {store.supports.takeaway && (
              <AppBadge tone="primary" className="px-2 py-0.5 text-xs font-semibold">
                Takeaway available
              </AppBadge>
            )}
            {store.supports.dineIn && (
              <AppBadge tone="neutral" className="px-2 py-0.5 text-xs font-semibold">
                Dine-in available
              </AppBadge>
            )}
          </div>

          {/* Quick Actions Grid */}
          <div className="pt-2 border-t border-divider">
            <Text
              variant="caption"
              tone="secondary"
              className="mb-2 tracking-wider font-semibold text-[10px]"
            >
              Store actions
            </Text>
            <div className="grid grid-cols-3 gap-2">
              <button
                type="button"
                onClick={handleOpenInMaps}
                className="flex flex-col items-center justify-center gap-1.5 rounded-[var(--radius-medium)] bg-bg-secondary p-3 text-xs font-medium text-text-secondary hover:bg-primary/10 hover:text-primary transition-colors cursor-pointer"
              >
                <Map className="h-4 w-4" />
                <span>Open Map</span>
              </button>
              <button
                type="button"
                onClick={handleNavigate}
                className="flex flex-col items-center justify-center gap-1.5 rounded-[var(--radius-medium)] bg-bg-secondary p-3 text-xs font-medium text-text-secondary hover:bg-primary/10 hover:text-primary transition-colors cursor-pointer"
              >
                <Navigation className="h-4 w-4" />
                <span>Directions</span>
              </button>
              {store.phone && safeStorePhone ? (
                <a
                  href={`tel:${safeStorePhone}`}
                  onClick={(e) => handleCall(e)}
                  aria-label={`Call ${store.name} at ${safeStorePhone}`}
                  className="flex flex-col items-center justify-center gap-1.5 rounded-[var(--radius-medium)] bg-bg-secondary p-3 text-xs font-medium text-text-secondary hover:bg-primary/10 hover:text-primary transition-colors cursor-pointer"
                >
                  <Phone className="h-4 w-4" />
                  <span>Call Store</span>
                </a>
              ) : store.phone ? (
                <button
                  type="button"
                  onClick={handleCall}
                  className="flex flex-col items-center justify-center gap-1.5 rounded-[var(--radius-medium)] bg-bg-secondary p-3 text-xs font-medium text-text-secondary hover:bg-primary/10 hover:text-primary transition-colors cursor-pointer"
                >
                  <Phone className="h-4 w-4" />
                  <span>Call Store</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={handleCopyAddress}
                  className="flex flex-col items-center justify-center gap-1.5 rounded-[var(--radius-medium)] bg-bg-secondary p-3 text-xs font-medium text-text-secondary hover:bg-primary/10 hover:text-primary transition-colors cursor-pointer"
                >
                  {copied ? (
                    <Check className="h-4 w-4 text-success" />
                  ) : (
                    <Copy className="h-4 w-4" />
                  )}
                  <span>{copied ? "Copied" : "Copy Addr"}</span>
                </button>
              )}
            </div>

            <div className="grid grid-cols-2 gap-2 mt-2">
              <button
                type="button"
                onClick={handleCopyAddress}
                className="flex items-center justify-center gap-2 rounded-[var(--radius-medium)] border border-divider p-2.5 text-xs font-medium text-text-secondary hover:border-primary/40 hover:text-primary transition-colors cursor-pointer"
              >
                {copied ? (
                  <Check className="h-3.5 w-3.5 text-success" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
                <span>{copied ? "Address Copied!" : "Copy Full Address"}</span>
              </button>
              <button
                type="button"
                onClick={handleShare}
                className="flex items-center justify-center gap-2 rounded-[var(--radius-medium)] border border-divider p-2.5 text-xs font-medium text-text-secondary hover:border-primary/40 hover:text-primary transition-colors cursor-pointer"
              >
                <Share2 className="h-3.5 w-3.5" />
                <span>Share Details</span>
              </button>
            </div>
          </div>

          {/* Select this store button */}
          <button
            type="button"
            onClick={() => {
              // Reason toast (not `disabled`) so the tap is never dead air;
              // the sheet stays open when the outlet cannot be selected.
              if (handleSelect()) setShowDetail(false);
            }}
            aria-disabled={isSelectionDisabled}
            className={cn(
              "w-full mt-2 py-3 px-4 rounded-[var(--radius-medium)] bg-primary text-white font-bold text-sm shadow-sm hover:bg-primary/90 transition-colors cursor-pointer",
              isSelectionDisabled && "cursor-not-allowed opacity-50 hover:bg-primary",
            )}
          >
            Select This Kitchen
          </button>
        </div>
      </BottomSheet>
    </>
  );
}
