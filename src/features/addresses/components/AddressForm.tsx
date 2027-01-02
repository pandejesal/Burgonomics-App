import * as React from "react";
import { createPortal } from "react-dom";
import { useCallback, useState, useEffect, useRef } from "react";
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Briefcase,
  Home,
  MapPin,
  Navigation,
} from "lucide-react";
import { AppButton } from "@/shared/components/common/AppButton";
import { TextField } from "@/shared/components/common/TextField";
import { Text } from "@/shared/components/common/Text";
import { cn } from "@/lib/utils";
import {
  describePinFieldProblem,
  formatPinCoordinate,
  isValidPin,
  nudgePin,
  parsePinCoordinate,
  type PinAxis,
  type PinDirection,
} from "@/features/addresses/utils/pinCoordinates";
import { addressRepository } from "@/features/addresses/repositories/AddressRepository";
import type { Address, AddressLabel } from "@/features/addresses/models";
import { useProfileStore } from "@/features/profile/state/profileStore";
import { useAuthStore } from "@/features/auth/state/authStore";
import { useLocationPermission } from "@/features/stores/hooks/useLocationPermission";
import { PlaceSearchBox } from "@/features/addresses/components/PlaceSearchBox";
import type { NominatimSearchResult } from "@/features/addresses/utils/nominatimSearch";
import { HapticService } from "@/core/services/haptics";
import { toast } from "sonner";
import { sanitizePhone } from "@/features/auth/utils/validators";
import { fetchWithTimeout } from "@/core/network/fetchWithTimeout";

// Leaflet imports
import "leaflet/dist/leaflet.css";
import L from "leaflet";
import { MapContainer, TileLayer, Marker, useMap, useMapEvents } from "react-leaflet";

// Create a custom Orange (Accent 10%) marker pin for the map
const customMarkerHtml = `
  <div style="
    background-color: var(--color-accent);
    width: 40px;
    height: 40px;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: 50% 50% 50% 0;
    transform: rotate(-45deg);
    box-shadow: 0 6px 12px rgba(194, 65, 12, 0.4);
    border: 3px solid white;
  ">
    <div style="width: 14px; height: 14px; background: white; border-radius: 50%; box-shadow: inset 0 2px 4px rgba(0,0,0,0.2);"></div>
  </div>
`;

const customIcon = L.divIcon({
  html: customMarkerHtml,
  className: "custom-leaflet-marker border-none bg-transparent",
  iconSize: [40, 40],
  iconAnchor: [20, 40],
});

interface Props {
  initial?: Address;
  onCancel: () => void;
  onSaved: (a: Address | { id: string }) => void;
}

const LABELS: Array<{ value: AddressLabel; label: string; Icon: typeof Home }> = [
  { value: "home", label: "Home", Icon: Home },
  { value: "work", label: "Work", Icon: Briefcase },
  { value: "other", label: "Other", Icon: MapPin },
];

/**
 * Keyboard equivalents of dragging the marker. The step is a typed constant in
 * pinCoordinates so the buttons, the tests and the clamps agree.
 */
const NUDGE_CONTROLS: Array<{ direction: PinDirection; label: string; Icon: typeof ArrowUp }> = [
  { direction: "north", label: "Move pin north", Icon: ArrowUp },
  { direction: "west", label: "Move pin west", Icon: ArrowLeft },
  { direction: "east", label: "Move pin east", Icon: ArrowRight },
  { direction: "south", label: "Move pin south", Icon: ArrowDown },
];

const DEFAULT_CENTER = { lat: 23.0225, lng: 72.5714 }; // Default Ahmedabad, Gujarat

/** Large camera/scroll motion is the vestibular trigger the preference targets. */
function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

// Helper component to center map when coordinates change programmatically
function MapController({ center }: { center: { lat: number; lng: number } }) {
  const map = useMap();
  useEffect(() => {
    // prefers-reduced-motion: jump straight to the pin instead of animating
    // the flight — large camera motion is the vestibular trigger to avoid.
    if (prefersReducedMotion()) {
      map.setView(center, map.getZoom());
    } else {
      map.flyTo(center, map.getZoom());
    }
  }, [center, map]);
  return null;
}

function MapClickHandler({ onMapClick }: { onMapClick: (lat: number, lng: number) => void }) {
  useMapEvents({
    click(e) {
      onMapClick(e.latlng.lat, e.latlng.lng);
    },
  });
  return null;
}

export function AddressForm({ initial, onCancel, onSaved }: Props) {
  const profile = useProfileStore((s) => s.profile);
  const authPhone = useAuthStore((s) => s.user?.phone);
  const {
    request: requestLocation,
    coords: userCoords,
    status: locationStatus,
    isLoading: isLocating,
  } = useLocationPermission();

  const [label, setLabel] = useState<AddressLabel>(initial?.label ?? "home");
  const [customLabel, setCustomLabel] = useState(initial?.customLabel ?? "");
  const [line1, setLine1] = useState(initial?.line1 ?? "");
  const [line2, setLine2] = useState(initial?.line2 ?? "");
  const [landmark, setLandmark] = useState(initial?.landmark ?? "");
  const [city, setCity] = useState(initial?.city ?? "");
  // No fabricated state: an unset state stays empty and must be chosen
  // explicitly (validated on submit) rather than pre-filled with a guess.
  const [state, setState] = useState(initial?.state ?? "");
  const [pincode, setPincode] = useState(initial?.pincode ?? "");
  const [isDefault, setIsDefault] = useState(initial?.isDefault ?? false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Synchronous in-flight guard: `busy` state only updates on re-render, so
  // two submits in the same tick (before the Keyboard awaits resolve) would
  // both pass a state check and create two addresses. A ref flips instantly.
  const submittingRef = useRef(false);

  const [mapCenter, setMapCenter] = useState({
    lat: initial?.lat || DEFAULT_CENTER.lat,
    lng: initial?.lng || DEFAULT_CENTER.lng,
  });
  // Only coordinates the customer actually confirmed (dragged pin or granted
  // GPS) may be persisted — the default map center is never a real location.
  const [pinPlaced, setPinPlaced] = useState(
    () => Number.isFinite(initial?.lat) && Number.isFinite(initial?.lng),
  );
  // Text mirrors of the pin, so the same position can be typed instead of
  // dragged. Seeded only from coordinates the address already has.
  const [pinDraft, setPinDraft] = useState(() => ({
    lat: Number.isFinite(initial?.lat) ? formatPinCoordinate(initial?.lat as number) : "",
    lng: Number.isFinite(initial?.lng) ? formatPinCoordinate(initial?.lng as number) : "",
  }));
  // Field problems are held back until the customer leaves the field, so a
  // half-typed "-" or "23." is not shouted at mid-keystroke.
  const [pinFieldTouched, setPinFieldTouched] = useState({ lat: false, lng: false });
  // (0, 0) parses as two valid numbers but is not a deliverable place.
  const [pinDraftRejected, setPinDraftRejected] = useState(false);

  const markerRef = useRef<L.Marker>(null);
  const formRef = useRef<HTMLFormElement>(null);
  // GPS auto-center + auto-geocode runs once per mount; later watchPosition
  // fixes must not yank the pin back or overwrite typed fields.
  const autoLocatedRef = useRef(false);
  // Monotonic token invalidates stale reverse-geocode responses: each new
  // invocation captures the current token and bails before any setState if a
  // newer invocation has since incremented it.
  const geocodeTokenRef = useRef(0);
  // Cancels the previous reverse-geocode request when a newer pin lands (or
  // the form unmounts) instead of letting stale responses race the token.
  const geocodeAbortRef = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      geocodeAbortRef.current?.abort();
    },
    [],
  );
  // Field-level dirty guards, checked *at response time*: an async pin/GPS
  // reverse-geocode may only fill fields the customer has not typed into.
  // Editing a saved address starts every field dirty so loaded values are
  // never clobbered by a late geocode reply.
  const line1EditedRef = useRef(Boolean(initial));
  const cityEditedRef = useRef(Boolean(initial));
  const pincodeEditedRef = useRef(Boolean(initial));
  const stateEditedRef = useRef(Boolean(initial));

  const reverseGeocode = useCallback(async (lat: number, lng: number) => {
    const token = ++geocodeTokenRef.current;
    geocodeAbortRef.current?.abort();
    const controller = new AbortController();
    geocodeAbortRef.current = controller;
    try {
      const response = await fetchWithTimeout(
        `https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lng}`,
        {},
        { signal: controller.signal, timeoutMs: 8_000 },
      );
      const data = await response.json();
      if (token !== geocodeTokenRef.current) return;

      if (data && data.address) {
        const {
          road,
          house_number,
          city: fetchedCity,
          town,
          village,
          postcode,
          state: fetchedState,
        } = data.address;

        const bestCity = fetchedCity || town || village;
        if (!cityEditedRef.current && bestCity) setCity(bestCity);
        if (!pincodeEditedRef.current && postcode) setPincode(postcode);
        if (!stateEditedRef.current && fetchedState) setState(fetchedState);

        let streetLine = "";
        if (house_number) streetLine += `${house_number} `;
        if (road) streetLine += road;

        if (!line1EditedRef.current) {
          if (streetLine) {
            setLine1(streetLine.trim());
          } else if (data.display_name) {
            setLine1(data.display_name.split(",")[0]);
          }
        }
      }
    } catch (err) {
      // Superseded/unmounted aborts are expected cancellation, not failures.
      if (err instanceof Error && err.name === "AbortError") return;
      console.warn("Reverse geocoding failed", err);
    }
  }, []);

  // --- Delivery pin ---------------------------------------------------------
  // One entry point for "the customer confirmed this position": a map tap, a
  // marker drag, GPS, typed coordinates and the nudge buttons all funnel
  // through commitPin so the map, the draft fields and the submit gate can
  // never disagree about where the pin is.
  const commitPin = useCallback((lat: number, lng: number) => {
    autoLocatedRef.current = true;
    if (!isValidPin({ lat, lng })) {
      // Keep the last good map center on screen, but refuse to persist it.
      setPinPlaced(false);
      return;
    }
    setMapCenter({ lat, lng });
    setPinPlaced(true);
  }, []);

  // Pointer/GPS sources also mirror the number into the inputs so the
  // coordinates on screen are always the ones that will be submitted.
  const commitPinFromMap = useCallback(
    (lat: number, lng: number, geocode: boolean) => {
      commitPin(lat, lng);
      setPinDraft({ lat: formatPinCoordinate(lat), lng: formatPinCoordinate(lng) });
      setPinFieldTouched({ lat: false, lng: false });
      setPinDraftRejected(false);
      if (geocode) void reverseGeocode(lat, lng);
    },
    [commitPin, reverseGeocode],
  );

  const handlePinDraftChange = (axis: PinAxis, raw: string) => {
    const next = { ...pinDraft, [axis]: raw };
    setPinDraft(next);

    const lat = parsePinCoordinate(next.lat, "lat");
    const lng = parsePinCoordinate(next.lng, "lng");
    // Typed digits must never masquerade as a confirmed pin: an unparseable
    // or out-of-range pair clears the gate instead of keeping a stale one.
    setPinDraftRejected(lat === 0 && lng === 0);
    commitPin(lat, lng);
  };

  const handlePinDraftBlur = (axis: PinAxis) => {
    setPinFieldTouched((touched) => ({ ...touched, [axis]: true }));
    // Geocode once per completed edit rather than on every keystroke, which
    // would fire a Nominatim request per character.
    const lat = parsePinCoordinate(pinDraft.lat, "lat");
    const lng = parsePinCoordinate(pinDraft.lng, "lng");
    if (isValidPin({ lat, lng })) void reverseGeocode(lat, lng);
  };

  const handleNudge = (direction: PinDirection) => {
    const lat = parsePinCoordinate(pinDraft.lat, "lat");
    const lng = parsePinCoordinate(pinDraft.lng, "lng");
    if (!isValidPin({ lat, lng })) return;
    const next = nudgePin({ lat, lng }, direction);
    commitPinFromMap(next.lat, next.lng, false);
  };

  const latitudeProblem = pinFieldTouched.lat ? describePinFieldProblem(pinDraft.lat, "lat") : null;
  const longitudeProblem = pinFieldTouched.lng
    ? describePinFieldProblem(pinDraft.lng, "lng")
    : null;

  useEffect(() => {
    if (!initial?.lat) {
      void requestLocation();
    }
  }, [initial?.lat, requestLocation]);

  useEffect(() => {
    if (!initial?.lat && locationStatus === "granted" && userCoords && !autoLocatedRef.current) {
      commitPinFromMap(userCoords.lat, userCoords.lng, true);
    }
  }, [locationStatus, userCoords, initial?.lat, commitPinFromMap]);

  const onMarkerDragEnd = useCallback(() => {
    const marker = markerRef.current;
    if (marker != null) {
      // A user-confirmed pin disables GPS auto-locate: a first fix that
      // resolves after the drag must not yank the pin back.
      const position = marker.getLatLng();
      commitPinFromMap(position.lat, position.lng, true);
    }
  }, [commitPinFromMap]);

  const handleMapClick = useCallback(
    (lat: number, lng: number) => {
      commitPinFromMap(lat, lng, true);
    },
    [commitPinFromMap],
  );

  const handlePlaceSelect = useCallback(
    (place: NominatimSearchResult) => {
      if (!cityEditedRef.current && place.city) setCity(place.city);
      if (!stateEditedRef.current && place.state) setState(place.state);
      if (!pincodeEditedRef.current && place.pincode) setPincode(place.pincode);
      if (!line1EditedRef.current && place.line1) setLine1(place.line1);
      const needsReverse = !place.city || !place.state || !place.pincode;
      commitPinFromMap(place.lat, place.lng, needsReverse);
    },
    [commitPinFromMap],
  );

  const handleInputFocus = (e: React.FocusEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    // The reveal scroll is decorative: honour prefers-reduced-motion instead
    // of animating the page under a keyboard user.
    e.target.scrollIntoView({
      behavior: prefersReducedMotion() ? "auto" : "smooth",
      block: "center",
    });
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingRef.current) return;
    submittingRef.current = true;
    setBusy(true);
    setError(null);

    // Dismiss keyboard on submit
    if (typeof window !== "undefined" && document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
    try {
      const { Keyboard } = await import("@capacitor/keyboard");
      await Keyboard.hide();
    } catch {
      // Keyboard plugin not active
    }

    // Explicit JS validation — native constraint validation can fail
    // silently inside Android WebView, so surface errors ourselves.
    if (!line1.trim()) {
      setError("Please enter your flat / house / building number.");
      toast.error("Please enter your flat / house / building number.");
      setBusy(false);
      submittingRef.current = false;
      return;
    }
    if (!city.trim()) {
      setError("Please enter your city.");
      toast.error("Please enter your city.");
      setBusy(false);
      submittingRef.current = false;
      return;
    }
    const cleanPincode = pincode.replace(/\D/g, "");
    if (cleanPincode.length !== 6) {
      setError("Please enter a valid 6-digit pincode.");
      toast.error("Please enter a valid 6-digit pincode.");
      setBusy(false);
      submittingRef.current = false;
      return;
    }

    if (!pinPlaced) {
      const message = pinDraftRejected
        ? "Latitude 0 and longitude 0 are in the ocean. Enter the coordinates of your delivery address."
        : "Please tap the map, drag the pin, or enter your latitude and longitude to confirm your delivery pin location.";
      setError(message);
      toast.error(message);
      setBusy(false);
      submittingRef.current = false;
      return;
    }

    // State is genuinely required — it must be chosen, never assumed.
    if (!state.trim()) {
      setError("Please enter your state.");
      toast.error("Please enter your state.");
      setBusy(false);
      submittingRef.current = false;
      return;
    }

    const rawProfilePhone = profile?.phone ? sanitizePhone(profile.phone) : "";
    const rawAuthPhone = authPhone ? sanitizePhone(authPhone) : "";
    const contactPhone =
      rawProfilePhone.length === 10
        ? rawProfilePhone
        : rawAuthPhone.length === 10
          ? rawAuthPhone
          : "";
    // A courier cannot deliver without a number, so an empty contactPhone is
    // a blocked save with a spoken reason — never a silently stored "".
    if (contactPhone.length !== 10) {
      setError("Please add a contact number so we can reach you about this delivery.");
      toast.error("Please add a contact number so we can reach you about this delivery.");
      setBusy(false);
      submittingRef.current = false;
      return;
    }

    const payload = {
      label,
      customLabel: label === "other" ? customLabel.trim() || undefined : undefined,
      // Only a name the customer actually has — never a stand-in persona.
      contactName: profile?.fullName?.trim() || undefined,
      contactPhone,
      line1: line1.trim(),
      line2: line2.trim() || undefined,
      landmark: landmark.trim() || undefined,
      city: city.trim(),
      state: state.trim(),
      pincode: pincode.replace(/\D/g, "").slice(0, 6),
      lat: pinPlaced ? mapCenter.lat : undefined,
      lng: pinPlaced ? mapCenter.lng : undefined,
      isDefault,
    };

    const res = initial
      ? await addressRepository.update(initial.id, payload)
      : await addressRepository.create(payload);

    setBusy(false);
    submittingRef.current = false;
    if (!res.success) {
      setError(res.error.message);
      toast.error(res.error.message);
      return;
    }
    void HapticService.notification("success");
    onSaved(initial ? { id: initial.id } : (res.data as Address));
  };

  return (
    <div className="space-y-6 pb-28">
      {/* 60-30-10 Brand Header */}
      <div className="space-y-1.5 text-center">
        <h2 className="type-headline-large text-text">Where's the food going?</h2>
        <p className="type-body-medium text-text-secondary">
          Tap the map, drag the pin, or type coordinates below to set your exact location
        </p>
      </div>

      {/* Place Search */}
      <PlaceSearchBox idPrefix="address-form" onSelect={handlePlaceSelect} />

      {/* Map Section */}
      <div
        className="overflow-hidden rounded-[var(--radius-large)] border-[3px] border-primary/10 shadow-brand relative"
        style={{ height: "260px", zIndex: 0 }}
      >
        <div role="img" aria-label="Delivery location map" className="h-full w-full">
          <MapContainer
            center={mapCenter}
            zoom={16}
            zoomControl={true}
            style={{ height: "100%", width: "100%" }}
          >
            <TileLayer
              attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
              url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
            />
            <Marker
              draggable={true}
              eventHandlers={{ dragend: onMarkerDragEnd }}
              position={mapCenter}
              ref={markerRef}
              icon={customIcon}
            />
            <MapController center={mapCenter} />
            <MapClickHandler onMapClick={handleMapClick} />
          </MapContainer>
        </div>

        <div className="absolute top-3 right-3" style={{ zIndex: 1000 }}>
          <button
            type="button"
            onClick={async () => {
              const result = await requestLocation();
              if (result?.coords) {
                commitPinFromMap(result.coords.lat, result.coords.lng, true);
              }
            }}
            disabled={isLocating}
            className="flex min-h-11 items-center gap-2 rounded-full border-2 border-white bg-primary px-4 py-2.5 type-label-large text-primary-foreground shadow-lg transition-colors hover:bg-primary-hover cursor-pointer"
          >
            <Navigation className={cn("h-4 w-4", isLocating && "animate-spin")} aria-hidden />
            {isLocating ? "Locating…" : "Locate Me"}
          </button>
        </div>

        <div
          className="absolute bottom-0 w-full bg-primary/95 p-3 text-center text-primary-foreground backdrop-blur-sm"
          style={{ zIndex: 1000 }}
        >
          <span className="type-caption">Double check your pin drop!</span>
        </div>
      </div>

      {(locationStatus === "denied" ||
        locationStatus === "blocked" ||
        locationStatus === "unavailable") && (
        <p role="status" className="type-caption text-text-secondary text-center">
          Location unavailable — enter your latitude and longitude below, or enable location in your
          browser settings and tap Locate Me.
        </p>
      )}

      {/* Form Fields */}
      <form
        id="address-entry-form"
        ref={formRef}
        noValidate
        onSubmit={submit}
        className="space-y-5 bg-surface rounded-[var(--radius-large)] p-1"
      >
        {/* Keyboard path to the same pin the map sets. The Leaflet marker is a
            div icon with no focus target, so without this a keyboard user with
            location denied can never confirm a pin — and delivery checkout
            refuses to run without one. */}
        <fieldset className="rounded-[var(--radius-large)] border border-divider bg-bg-secondary/60 p-4">
          <legend className="type-label-large px-1 text-text-secondary">
            Delivery pin coordinates
          </legend>
          <p className="type-caption mb-3 text-text-secondary">
            Type both values, or nudge the pin. This sets the same pin as the map above.
          </p>
          <div className="grid grid-cols-2 gap-3">
            <TextField
              id="address-latitude"
              label="Latitude"
              inputMode="decimal"
              autoComplete="off"
              spellCheck={false}
              value={pinDraft.lat}
              onFocus={handleInputFocus}
              onChange={(e) => handlePinDraftChange("lat", e.target.value)}
              onBlur={() => handlePinDraftBlur("lat")}
              helper="Between −90 and 90"
              error={latitudeProblem ?? undefined}
            />
            <TextField
              id="address-longitude"
              label="Longitude"
              inputMode="decimal"
              autoComplete="off"
              spellCheck={false}
              value={pinDraft.lng}
              onFocus={handleInputFocus}
              onChange={(e) => handlePinDraftChange("lng", e.target.value)}
              onBlur={() => handlePinDraftBlur("lng")}
              helper="Between −180 and 180"
              error={longitudeProblem ?? undefined}
            />
          </div>
          <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
            <p role="status" className="type-caption text-text-secondary">
              {pinPlaced
                ? `Pin set at ${formatPinCoordinate(mapCenter.lat)}, ${formatPinCoordinate(mapCenter.lng)}`
                : "No pin set yet — type both coordinates or use the map."}
            </p>
            <div
              role="group"
              aria-label="Nudge the delivery pin"
              className="grid grid-cols-2 gap-1.5"
            >
              {NUDGE_CONTROLS.map(({ direction, label, Icon }) => (
                <button
                  key={direction}
                  type="button"
                  onClick={() => handleNudge(direction)}
                  disabled={!pinPlaced}
                  aria-label={label}
                  className="flex h-11 w-11 cursor-pointer items-center justify-center rounded-[var(--radius-small)] border border-divider bg-surface text-text-secondary transition-colors hover:border-primary/40 hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <Icon className="h-4 w-4" aria-hidden />
                </button>
              ))}
            </div>
          </div>
        </fieldset>

        <fieldset>
          <legend className="type-label-large mb-3 text-text-secondary">Save as</legend>
          <div className="flex gap-3">
            {LABELS.map((opt) => {
              const active = label === opt.value;
              const Icon = opt.Icon;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => {
                    void HapticService.impact("light");
                    setLabel(opt.value);
                  }}
                  aria-pressed={active}
                  className={cn(
                    "flex min-h-11 flex-1 flex-col items-center justify-center gap-1.5 rounded-[var(--radius-medium)] border-2 py-3 transition-colors cursor-pointer",
                    active
                      ? "border-primary bg-primary/10 text-primary-text shadow-sm"
                      : "border-divider bg-bg-secondary text-text-secondary hover:border-primary/40",
                  )}
                >
                  <Icon className="h-5 w-5" aria-hidden />
                  <span className="type-label-large">{opt.label}</span>
                </button>
              );
            })}
          </div>
        </fieldset>

        {label === "other" && (
          <TextField
            id="address-nickname"
            label="Nickname"
            placeholder="e.g. Parents' place"
            value={customLabel}
            onFocus={handleInputFocus}
            onChange={(e) => setCustomLabel(e.target.value.slice(0, 30))}
          />
        )}

        <div className="space-y-4 pt-2">
          <TextField
            id="address-line1"
            label="Flat / house / building"
            value={line1}
            onFocus={handleInputFocus}
            onChange={(e) => {
              setLine1(e.target.value);
              line1EditedRef.current = true;
            }}
            autoComplete="address-line1"
            required
          />
          <TextField
            id="address-line2"
            label="Area / street (optional)"
            value={line2}
            onFocus={handleInputFocus}
            onChange={(e) => setLine2(e.target.value)}
            autoComplete="address-line2"
          />
          <TextField
            id="address-landmark"
            label="Landmark (optional)"
            value={landmark}
            onFocus={handleInputFocus}
            onChange={(e) => setLandmark(e.target.value)}
            placeholder="Near…"
          />
          <div className="grid grid-cols-2 gap-4">
            <TextField
              id="address-city"
              label="City"
              value={city}
              onFocus={handleInputFocus}
              onChange={(e) => {
                setCity(e.target.value);
                cityEditedRef.current = true;
              }}
              autoComplete="address-level2"
              required
            />
            <TextField
              id="address-state"
              label="State"
              value={state}
              onFocus={handleInputFocus}
              onChange={(e) => {
                setState(e.target.value);
                stateEditedRef.current = true;
              }}
              autoComplete="address-level1"
              required
            />
          </div>
          <TextField
            id="address-pincode"
            label="Pincode"
            type="tel"
            inputMode="numeric"
            maxLength={6}
            value={pincode}
            onFocus={handleInputFocus}
            onChange={(e) => {
              setPincode(e.target.value.replace(/\D/g, ""));
              pincodeEditedRef.current = true;
            }}
            autoComplete="postal-code"
            required
          />
        </div>

        <label className="flex items-center gap-3 p-3 mt-2 rounded-[var(--radius-small)] bg-bg-secondary border border-divider cursor-pointer">
          <input
            type="checkbox"
            checked={isDefault}
            onChange={(e) => setIsDefault(e.target.checked)}
            className="h-5 w-5 accent-primary rounded cursor-pointer"
          />
          <span className="type-body-medium font-semibold text-primary">
            Make this my default address
          </span>
        </label>

        {error && (
          <div
            role="alert"
            className="p-3 rounded-[var(--radius-small)] bg-error/10 border border-error/20"
          >
            <Text variant="bodyMedium" tone="error" className="font-semibold text-center block">
              {error}
            </Text>
          </div>
        )}
      </form>

      {/* Sticky Save Bar pinned to bottom sitting above keyboard */}
      {typeof document !== "undefined" &&
        createPortal(
          <div className="fixed inset-x-0 bottom-0 z-40 border-t border-divider bg-surface/95 backdrop-blur-md px-4 py-3 pb-[calc(12px+env(safe-area-inset-bottom,0px))] shadow-high">
            <div className="mx-auto flex max-w-[560px] items-center gap-3">
              <AppButton
                type="button"
                variant="outlined"
                onClick={onCancel}
                className="shrink-0 border-2 border-divider px-5 font-semibold text-text-secondary"
              >
                Cancel
              </AppButton>
              <AppButton
                type="submit"
                form="address-entry-form"
                fullWidth
                loading={busy}
                variant="primary"
                className="font-semibold shadow-brand"
              >
                {initial ? "Save changes" : "Save address"}
              </AppButton>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
