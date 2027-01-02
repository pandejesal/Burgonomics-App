import * as React from "react";
import { Bike, Check, Clock, MapPin, ShoppingBag, Utensils } from "lucide-react";
import { cn } from "@/lib/utils";
import { BottomSheet } from "@/shared/components/common/BottomSheet";
import { AppButton } from "@/shared/components/common/AppButton";
import { AppBadge } from "@/shared/components/common/AppBadge";
import { Text } from "@/shared/components/common/Text";
import type { Fulfillment, Store } from "@/features/stores/models/Store";
import { storeSupportsFulfillment } from "@/features/stores/state/storeStore";
import { useRovingRadioGroup } from "@/shared/a11y/useRovingRadioGroup";
import { MAX_PICKUP_DISTANCE_KM } from "@/features/stores/utils/serviceArea";
import { resolveStoreOpenState } from "@/features/stores/utils/openState";
import {
  outletConfigService,
  STORE_NOT_LINKED_CODE,
} from "@/features/stores/services/outletConfigService";

/**
 * MT-05 pickup geofence: Dine-In and Takeaway mean the customer physically
 * travels to the branch, so they are blocked beyond
 * {@link MAX_PICKUP_DISTANCE_KM}. Unknown distance (`null`) fails open.
 */
function isPickupTooFar(store: Store | null, fulfillment: Fulfillment): boolean {
  if (fulfillment !== "takeaway" && fulfillment !== "dinein") return false;
  const distanceKm = store?.distanceKm;
  return distanceKm != null && distanceKm > MAX_PICKUP_DISTANCE_KM;
}

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  store: Store | null;
  value: Fulfillment | null;
  onConfirm: (f: Fulfillment) => void;
  /** Optional custom title. */
  title?: string;
}

interface OptionMeta {
  key: Fulfillment;
  title: string;
  Icon: typeof Bike;
  description: string;
  supported: boolean;
  detail: React.ReactNode;
}

/**
 * FulfillmentSheet — the primary Order Fulfillment Selection surface.
 * Rendered as a Bottom Sheet. Options rendered are strictly driven by
 * `store.supports` — unsupported methods are visibly disabled with a
 * reason chip so the user understands why.
 */
export function FulfillmentSheet({
  open,
  onOpenChange,
  store,
  value,
  onConfirm,
  title = "How would you like your order?",
}: Props) {
  const [selected, setSelected] = React.useState<Fulfillment | null>(value);

  React.useEffect(() => {
    if (open) setSelected(value);
  }, [open, value]);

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

  // Closed stores with configured hours still let customers browse and choose
  // a fulfillment mode; Cart and Checkout enforce kitchen-hours gating before
  // any order is placed. Unlinked/unavailable outlets and stores without a
  // valid schedule stay blocked.
  const openState = store ? resolveStoreOpenState(store) : null;
  const hoursUnknown = Boolean(openState?.hoursUnconfigured || openState?.hoursInvalid);
  const closedNow = Boolean(openState && !openState.isOpen);
  const availabilityBlocked = onlineUnavailable || hoursUnknown;

  const options: OptionMeta[] = React.useMemo(() => {
    const s = store;
    return [
      {
        key: "delivery",
        title: "Delivery",
        Icon: Bike,
        description: "We'll deliver your order to your selected address.",
        supported: !!s?.supports.delivery && !availabilityBlocked,
        detail: (
          <div className="flex flex-wrap items-center gap-2">
            <AppBadge tone="neutral">
              <Clock className="mr-1 inline h-3 w-3" aria-hidden />
              {s?.etaMinutes != null
                ? `Delivery ETA ${s.etaMinutes} min`
                : "Delivery ETA unavailable"}
            </AppBadge>
            {typeof s?.deliveryFee === "number" && (
              // R8: the courier fare is quoted per order at checkout; showing
              // the store doc's static fee here would be a number we never charge.
              <AppBadge tone="neutral">Fee calculated at checkout</AppBadge>
            )}
            {s?.supports.delivery && (
              <Text variant="caption" tone="secondary">
                Available in your area
              </Text>
            )}
          </div>
        ),
      },
      {
        key: "takeaway",
        title: "Takeaway",
        Icon: ShoppingBag,
        description: "Pick up your order directly from the restaurant.",
        supported: !!s?.supports.takeaway && !isPickupTooFar(s, "takeaway") && !availabilityBlocked,
        detail: (
          <div className="flex flex-wrap items-center gap-2">
            <AppBadge tone="neutral">
              <Clock className="mr-1 inline h-3 w-3" aria-hidden />
              {s?.pickupEtaMinutes != null
                ? `Ready in ${s.pickupEtaMinutes} min`
                : "Prep time on confirmation"}
            </AppBadge>
            {isPickupTooFar(s, "takeaway") && <AppBadge tone="error">Too far (&gt;25 km)</AppBadge>}
            {s?.address && (
              <Text variant="caption" tone="secondary" className="line-clamp-1">
                <MapPin className="mr-1 inline h-3 w-3" aria-hidden />
                {s.address}
              </Text>
            )}
          </div>
        ),
      },
      {
        key: "dinein",
        title: "Dine-In",
        Icon: Utensils,
        description: "Enjoy your meal at the restaurant.",
        supported: !!s?.supports.dineIn && !isPickupTooFar(s, "dinein") && !availabilityBlocked,
        detail: (
          <div className="flex flex-wrap items-center gap-2">
            <Text variant="caption" tone="secondary" className="line-clamp-1">
              {s?.name ?? ""}
            </Text>
            <AppBadge
              tone={
                onlineUnavailable || hoursUnknown
                  ? "neutral"
                  : openState?.isOpen
                    ? "success"
                    : s
                      ? "error"
                      : "neutral"
              }
            >
              {onlineUnavailable
                ? "Not taking orders"
                : hoursUnknown
                  ? "Hours unavailable"
                  : openState?.isOpen
                    ? "Open now"
                    : "Closed"}
            </AppBadge>
            <AppBadge tone="neutral">
              <Clock className="mr-1 inline h-3 w-3" aria-hidden />
              {s?.pickupEtaMinutes != null
                ? `Ready in ${s.pickupEtaMinutes} min`
                : "Prep time on confirmation"}
            </AppBadge>
            {isPickupTooFar(s, "dinein") && <AppBadge tone="error">Too far (&gt;25 km)</AppBadge>}
          </div>
        ),
      },
    ];
  }, [store, availabilityBlocked, onlineUnavailable, hoursUnknown, openState?.isOpen]);

  const canConfirm =
    selected != null &&
    !availabilityBlocked &&
    storeSupportsFulfillment(store, selected) &&
    !isPickupTooFar(store, selected) &&
    (options.find((option) => option.key === selected)?.supported ?? false);

  // APG roving tabindex: one tab stop, arrows move the local `selected` state.
  // Unsupported options are natively disabled, so arrows and Tab skip them.
  const { tabIndexFor, handleGroupKeyDown } = useRovingRadioGroup(
    options.map(({ key, supported }) => ({ id: key, disabled: !supported })),
    selected,
    (id) => {
      const option = options.find((candidate) => candidate.key === id);
      if (option?.supported) setSelected(id);
    },
  );

  return (
    <BottomSheet
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      description={store ? `Choose how you'd like your order from ${store.name}.` : undefined}
    >
      {store && (availabilityBlocked || closedNow) && (
        <div
          role="note"
          className="mb-3 rounded-[var(--radius-medium)] border border-warning/40 bg-warning/10 p-3 text-xs font-medium text-text-primary"
        >
          {onlineUnavailable
            ? `${store.name} isn't taking online orders right now.`
            : hoursUnknown
              ? `${store.name}'s hours are unavailable right now.`
              : `${store.name} is closed right now. You can browse the menu, and ordering opens during kitchen hours.`}
        </div>
      )}
      <div
        role="radiogroup"
        aria-label="Fulfillment method"
        className="flex flex-col gap-2"
        onKeyDown={handleGroupKeyDown}
      >
        {options.map(({ key, title: t, Icon, description, supported, detail }) => {
          const active = selected === key;
          const disabled = !supported;
          return (
            <button
              key={key}
              type="button"
              role="radio"
              aria-checked={active}
              aria-disabled={disabled}
              disabled={disabled}
              data-roving-value={key}
              tabIndex={tabIndexFor(key)}
              onClick={() => !disabled && setSelected(key)}
              className={cn(
                "group flex min-h-[88px] w-full items-start gap-3 rounded-[var(--radius-large)] border-[1.5px] p-4 text-left transition-all",
                "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
                disabled && "cursor-not-allowed opacity-50",
                !disabled && active
                  ? "border-primary bg-primary/5 shadow-sm scale-[1.01]"
                  : "border-divider bg-surface hover:border-primary/40",
              )}
            >
              <div
                className={cn(
                  "grid h-11 w-11 shrink-0 place-items-center rounded-full transition-colors",
                  active
                    ? "bg-primary text-primary-foreground"
                    : "bg-bg-secondary text-text-secondary",
                )}
              >
                <Icon className="h-5 w-5" aria-hidden />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <Text variant="titleMedium">{t}</Text>
                  {!supported && <AppBadge tone="neutral">Unavailable</AppBadge>}
                  {active && supported && (
                    <span
                      className="ml-auto inline-flex items-center gap-1 text-primary animate-in fade-in zoom-in duration-200"
                      aria-hidden
                    >
                      <Check className="h-4 w-4" />
                    </span>
                  )}
                </div>
                <Text variant="bodyMedium" tone="secondary" className="mt-0.5">
                  {description}
                </Text>
                <div className="mt-2">{detail}</div>
              </div>
            </button>
          );
        })}
      </div>

      <div className="mt-4 flex flex-col gap-2">
        <AppButton
          variant="primary"
          size="lg"
          disabled={!canConfirm}
          onClick={() => selected && onConfirm(selected)}
        >
          Continue
        </AppButton>
      </div>
    </BottomSheet>
  );
}
