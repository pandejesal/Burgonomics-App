import React, { useState } from "react";
import {
  Camera,
  X,
  Clock,
  PackageX,
  UtensilsCrossed,
  RefreshCw,
  CreditCard,
  MessageCircle,
  type LucideIcon,
} from "lucide-react";
import { toast } from "sonner";
import type { TicketCategory, CreateTicketResult } from "../hooks/useCustomerTickets";
import {
  createSupportIdempotencyKey,
  isHeicEvidenceFile,
  isSvgEvidenceFile,
  HEIC_EVIDENCE_ERROR_MESSAGE,
} from "../services/supportService";
import type { Order } from "@/features/orders";
import { resolveOrderStatus } from "@/features/orders/utils/orderStatusMeta";

interface CreateTicketFormProps {
  orders?: Order[];
  preselectedOrderId?: string;
  /**
   * Payment deep link with no orderId: never preselect the most recent
   * order (it is unrelated — payment may have failed before order
   * creation), and offer the explicit "not linked" option instead.
   */
  noOrderPreselection?: boolean;
  initialCategory?: TicketCategory;
  initialDescription?: string;
  isSubmitting?: boolean;
  /** Directory/recent stores offered when no active store is selected. */
  stores?: readonly { id: string; name: string }[];
  /** False shows the store picker / order-branch routing instead of a dead end. */
  hasActiveStore?: boolean;
  onSubmit: (data: {
    orderId?: string;
    orderShortCode?: string;
    category: TicketCategory;
    description: string;
    photos: string[];
    photoFiles: File[];
    /** Explicit confirmation to submit after a photo-upload failure. */
    submitWithoutPhotos?: boolean;
    /** Server-written branchId of the selected order, when it has one. */
    branchId?: string;
    /** Picked store (no active store, no order branch) for the hook to resolve. */
    storeId?: string;
    /**
     * Retry key for this draft. The form owns it: one key per draft, reused by
     * every attempt, rotated only once the server confirms the ticket. The
     * backend derives the ticket id from it, so a retried submit after a lost
     * response returns the same ticket instead of a duplicate.
     */
    idempotencyKey?: string;
  }) => Promise<CreateTicketResult | void> | void;
  onCancel?: () => void;
}

const CATEGORIES: { code: TicketCategory; label: string; Icon: LucideIcon }[] = [
  { code: "LATE_DELIVERY", label: "Delayed Delivery", Icon: Clock },
  { code: "MISSING_ITEM", label: "Missing Item", Icon: PackageX },
  { code: "FOOD_QUALITY", label: "Cold / Soggy Food", Icon: UtensilsCrossed },
  { code: "WRONG_ORDER", label: "Wrong Item Delivered", Icon: RefreshCw },
  { code: "PAYMENT_ISSUE", label: "Payment / Charge Issue", Icon: CreditCard },
  { code: "OTHER", label: "General Feedback", Icon: MessageCircle },
];

export function CreateTicketForm({
  orders = [],
  preselectedOrderId,
  noOrderPreselection,
  initialCategory,
  initialDescription,
  isSubmitting = false,
  stores = [],
  hasActiveStore,
  onSubmit,
  onCancel,
}: CreateTicketFormProps) {
  // Payment topic without an orderId must not silently attach the most
  // recent unrelated order (wrong branch routing). The route passes
  // `noOrderPreselection` for `?topic=payment` with no `?orderId=`; a
  // payment-prefilled form without a preselected order means the same.
  const suppressDefaultOrder =
    noOrderPreselection === true || (initialCategory === "PAYMENT_ISSUE" && !preselectedOrderId);
  const initialOrderId = preselectedOrderId || (suppressDefaultOrder ? "" : orders[0]?.id || "");
  const [selectedOrderId, setSelectedOrderId] = useState<string>(initialOrderId);
  // Distinct picker options: directory/recent stores first, then the store
  // snapshot carried by each past order (real outlets the customer used).
  const storeOptions = React.useMemo(() => {
    const byId = new Map<string, { id: string; name: string }>();
    for (const s of stores) if (s.id && !byId.has(s.id)) byId.set(s.id, { id: s.id, name: s.name });
    for (const o of orders) {
      const snap = o.store;
      if (snap?.id && !byId.has(snap.id)) byId.set(snap.id, { id: snap.id, name: snap.name });
    }
    return [...byId.values()];
  }, [stores, orders]);
  const matchedOrder = orders.find((o) => o.id === selectedOrderId);
  const orderBranchId = matchedOrder?.branchId?.trim() ? matchedOrder.branchId.trim() : undefined;
  const needsStorePicker = !orderBranchId && hasActiveStore === false;
  const [selectedStoreId, setSelectedStoreId] = useState<string>(() => {
    const initial = orders.find((o) => o.id === initialOrderId);
    const snapId = initial?.store?.id;
    return typeof snapId === "string" ? snapId : "";
  });
  // Changing the related order re-preselects that order's store in the picker.
  React.useEffect(() => {
    const snapId = matchedOrder?.store?.id;
    setSelectedStoreId(typeof snapId === "string" ? snapId : "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedOrderId]);
  const effectiveStoreId = storeOptions.some((s) => s.id === selectedStoreId)
    ? selectedStoreId
    : "";
  const [category, setCategory] = useState<TicketCategory>(initialCategory ?? "FOOD_QUALITY");
  const [description, setDescription] = useState(initialDescription ?? "");
  // Local files only — previews use object URLs, uploads go to Storage via
  // the ticket hook. Nothing base64 is ever produced or persisted here.
  const [photoFiles, setPhotoFiles] = useState<File[]>([]);
  const [previews, setPreviews] = useState<string[]>([]);
  // Set only when the hook rejects a submit for PHOTO_UPLOAD_FAILED: the
  // form (text + files) is retained and the user chooses retry vs. proceed.
  const [photoUploadFailed, setPhotoUploadFailed] = useState(false);

  /**
   * ONE retry key per DRAFT (idempotency).
   *
   * A submit whose response was lost (timeout, dropped connection, app
   * backgrounded) used to look like "nothing happened", so the next attempt
   * posted the same draft again and the server minted a second ticket. The key
   * is created once for this draft, sent on every attempt, and rotated ONLY
   * after the server confirms the ticket — so every retry of the same draft is
   * the SAME submission to the backend.
   */
  const idempotencyKeyRef = React.useRef<string | null>(null);
  if (idempotencyKeyRef.current === null) {
    idempotencyKeyRef.current = createSupportIdempotencyKey();
  }

  // Revoke object URLs only on unmount. Revoking on every previews change
  // killed URLs that were still rendered (adding B revoked A's live preview;
  // removing one shifted surviving URLs into revoked slots).
  const previewsRef = React.useRef<string[]>([]);
  previewsRef.current = previews;
  React.useEffect(() => {
    return () => {
      for (const url of previewsRef.current) URL.revokeObjectURL(url);
    };
  }, []);

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;

    // Validate first: invalid files must not count toward the 3-photo
    // limit, or a batch like [valid, valid, notes.txt] would be rejected
    // wholesale with a misleading over-limit toast.
    const accepted: File[] = [];
    for (const file of Array.from(files)) {
      if (file.size > 5 * 1024 * 1024) {
        toast.error(`File ${file.name} exceeds 5MB limit`);
        continue;
      }
      if (isHeicEvidenceFile(file)) {
        toast.error(HEIC_EVIDENCE_ERROR_MESSAGE);
        continue;
      }
      if (!file.type.startsWith("image/") || isSvgEvidenceFile(file)) {
        toast.error(`File ${file.name} is not a supported image`);
        continue;
      }
      accepted.push(file);
    }

    if (photoFiles.length + accepted.length > 3) {
      toast.error("You can upload a maximum of 3 photos");
      // Reset so the same selection can be re-picked (browsers suppress
      // `change` for an unchanged value) instead of trapping the input.
      // No object URLs were created yet, so nothing leaks on rejection.
      e.target.value = "";
      return;
    }

    if (accepted.length > 0) {
      const newPreviews = accepted.map((file) => URL.createObjectURL(file));
      setPhotoUploadFailed(false);
      setPhotoFiles((prev) => [...prev, ...accepted].slice(0, 3));
      setPreviews((prev) => [...prev, ...newPreviews].slice(0, 3));
    }
    // Reset the input so the same file can be re-picked after removal.
    e.target.value = "";
  };

  const handleRemovePhoto = (index: number) => {
    setPhotoUploadFailed(false);
    setPhotoFiles((prev) => prev.filter((_, i) => i !== index));
    setPreviews((prev) => {
      const removed = prev[index];
      if (removed) URL.revokeObjectURL(removed);
      return prev.filter((_, i) => i !== index);
    });
  };

  const buildPayload = (submitWithoutPhotos: boolean) => {
    const shortCode = matchedOrder?.shortCode || selectedOrderId?.slice(-6).toUpperCase();
    return {
      orderId: selectedOrderId || undefined,
      orderShortCode: shortCode || undefined,
      category,
      description: description.trim(),
      photos: [],
      photoFiles: submitWithoutPhotos ? [] : photoFiles,
      submitWithoutPhotos,
      // Order-linked branch wins; otherwise the hook resolves the picked
      // store (shown only when no active store exists).
      branchId: orderBranchId,
      storeId: needsStorePicker && effectiveStoreId ? effectiveStoreId : undefined,
      // Same draft, same key, however many times it is retried.
      idempotencyKey: idempotencyKeyRef.current ?? undefined,
    };
  };

  // Returns true when the submit is known to have failed only on photos,
  // so the retained form can offer the explicit proceed-without-photos path.
  // Synchronous in-flight guard: `isSubmitting` only flips after the parent
  // re-renders, so a second submit in the same tick (double-tap / Enter
  // repeat) must join the running submission instead of posting twice.
  const submitInFlightRef = React.useRef<Promise<boolean> | null>(null);
  const submitTicket = (submitWithoutPhotos: boolean): Promise<boolean> => {
    if (submitInFlightRef.current) return submitInFlightRef.current;
    const run = (async (): Promise<boolean> => {
      const res = await onSubmit(buildPayload(submitWithoutPhotos));
      const photoFailed = res?.success === false && res.error?.code === "PHOTO_UPLOAD_FAILED";
      setPhotoUploadFailed(photoFailed);
      // Rotate the retry key on a CONFIRMED ticket. A failure (or an
      // unknown/void result) keeps it: the next attempt of this draft must
      // resolve to the same ticket if the failed request actually committed.
      if (res?.success === true) {
        idempotencyKeyRef.current = createSupportIdempotencyKey();
      } else if (res?.error?.code === "TICKET_IDEMPOTENCY_CONFLICT") {
        // The key already raised a DIFFERENT ticket (the draft was edited).
        // Keeping it repeats the 409 forever; rotating makes the NEXT explicit
        // submission a new intent. The copy tells the operator to check the
        // existing ticket first, so this is not a silent duplicate.
        idempotencyKeyRef.current = createSupportIdempotencyKey();
      }
      return photoFailed;
    })();
    submitInFlightRef.current = run;
    const release = () => {
      if (submitInFlightRef.current === run) submitInFlightRef.current = null;
    };
    void run.then(release, release);
    return run;
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!category) {
      toast.error("Please choose an issue category");
      return;
    }
    if (description.trim().length < 10) {
      toast.error("Please enter a description of at least 10 characters");
      return;
    }
    if (needsStorePicker && storeOptions.length > 0 && !effectiveStoreId) {
      toast.error("Please pick the store this ticket is about");
      return;
    }
    void submitTicket(false);
  };

  return (
    <form
      onSubmit={handleSubmit}
      className="space-y-5 rounded-3xl border border-divider bg-surface p-5 text-text shadow-xl"
    >
      {/* Header */}
      <div className="border-b border-divider pb-3">
        <h2 className="type-title-large flex items-center gap-2 text-text">
          <span>Report an Issue / Support Ticket</span>
        </h2>
        <p className="mt-1 text-sm leading-relaxed text-text-secondary">
          Send the details below and we&apos;ll route this ticket to the team for the store it
          concerns. You can follow the reply under Your Tickets.
        </p>
      </div>

      {/* 1. Order Selector. A deep-linked `?orderId=` must stay visible (and
          clearable) even before/without a loaded order list, otherwise the
          customer cannot see or remove the link the ticket carries. */}
      {(orders.length > 0 || !!preselectedOrderId) && (
        <div className="space-y-2">
          <label
            htmlFor="support-related-order"
            className="block type-label-large text-text-secondary"
          >
            Select related order
          </label>
          <select
            id="support-related-order"
            value={selectedOrderId}
            onChange={(e) => setSelectedOrderId(e.target.value)}
            className="min-h-11 w-full rounded-xl border border-divider bg-bg-secondary px-3 py-2 text-base font-medium text-text focus:border-primary focus:outline-none"
          >
            <option value="">
              {suppressDefaultOrder ? "Not linked to an order" : "-- No specific order --"}
            </option>
            {/* Deep-linked order not (yet) in the loaded list: still preselect it. */}
            {preselectedOrderId && !orders.some((o) => o.id === preselectedOrderId) && (
              <option value={preselectedOrderId}>
                #{preselectedOrderId.slice(-6).toUpperCase()} • Burgonomics
              </option>
            )}
            {orders.map((o) => {
              // Cache rows keep the raw persisted status (flat legacy strings
              // included), so normalize per row like the order cards do and
              // render the resolved label instead of an empty "()".
              const status = resolveOrderStatus(o);
              return (
                <option key={o.id} value={o.id}>
                  #{o.shortCode || o.id.slice(-6).toUpperCase()} • {o.store?.name || "Burgonomics"}{" "}
                  ({status.label})
                </option>
              );
            })}
          </select>
        </div>
      )}

      {/* Related order carries its server branch — offer that routing
          explicitly instead of failing when no active store is selected. */}
      {orderBranchId && (
        <p role="status" className="text-sm text-text-secondary">
          This ticket will go to{" "}
          <span className="font-semibold text-text">
            {matchedOrder?.store?.name || "your order's store"}
          </span>{" "}
          from your selected order.
        </p>
      )}

      {/* No active store and no order branch: let the customer pick the
          store here rather than hitting a dead-end error on submit. */}
      {needsStorePicker && (
        <div className="space-y-2">
          <label
            htmlFor="support-ticket-store"
            className="block type-label-large text-text-secondary"
          >
            Store for this ticket
          </label>
          <select
            id="support-ticket-store"
            value={effectiveStoreId}
            onChange={(e) => setSelectedStoreId(e.target.value)}
            required={storeOptions.length > 0}
            className="min-h-11 w-full rounded-xl border border-divider bg-bg-secondary px-3 py-2 text-base font-medium text-text focus:border-primary focus:outline-none"
          >
            <option value="">Select a store…</option>
            {storeOptions.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
          <p className="text-sm text-text-secondary">
            {storeOptions.length > 0
              ? "No store is selected right now — pick one so we can route this ticket to the right team."
              : "Select a related order above, or choose a store on the Stores page first, so we can route this ticket."}
          </p>
        </div>
      )}

      {/* 2. Issue Category Grid */}
      <fieldset className="space-y-2">
        <legend className="type-label-large text-text-secondary">Issue category</legend>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          {CATEGORIES.map((cat) => (
            <button
              key={cat.code}
              type="button"
              onClick={() => setCategory(cat.code)}
              aria-pressed={category === cat.code}
              className={`min-h-11 rounded-2xl border p-3 text-left transition-colors cursor-pointer ${
                category === cat.code
                  ? "border-primary bg-primary text-primary-foreground shadow-xs"
                  : "border-divider bg-bg-secondary text-text-secondary hover:text-text"
              }`}
            >
              <div className="mb-1" aria-hidden>
                <cat.Icon className="h-4 w-4" />
              </div>
              <span className="block text-sm font-semibold leading-tight">{cat.label}</span>
            </button>
          ))}
        </div>
      </fieldset>

      {/* 3. Description Field */}
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <label htmlFor="support-description" className="type-label-large text-text-secondary">
            Describe the problem
          </label>
          <span
            id="support-description-counter"
            aria-live="polite"
            className={`text-sm ${description.trim().length >= 10 ? "text-success" : "text-text-secondary"}`}
          >
            {description.trim().length}/10 min chars
          </span>
        </div>
        <textarea
          id="support-description"
          rows={4}
          value={description}
          aria-describedby="support-description-counter"
          onChange={(e) => setDescription(e.target.value)}
          placeholder="Please share specific details (e.g. burger was cold upon arrival, or missing Peri Peri dip)."
          className="w-full rounded-2xl border border-divider bg-bg-secondary px-4 py-3 text-base leading-relaxed text-text placeholder:text-text-secondary focus:border-primary focus:outline-none"
          required
        />
      </div>

      {/* 4. Photo Upload Area */}
      <div className="space-y-2">
        <label className="block type-label-large text-text-secondary">
          Attach photos (optional, max 3)
        </label>

        <div className="flex items-center gap-2.5">
          {previews.map((src, index) => (
            <div
              key={index}
              className="group relative h-16 w-16 overflow-hidden rounded-xl border border-divider"
            >
              <img
                src={src}
                alt={`Attachment ${index + 1}`}
                className="h-full w-full object-cover"
              />
              <button
                type="button"
                onClick={() => handleRemovePhoto(index)}
                aria-label={`Remove attachment ${index + 1}`}
                className="absolute right-1 top-1 grid min-h-11 min-w-11 place-items-center rounded-full bg-black/80 p-1 text-white transition-colors hover:bg-error cursor-pointer"
              >
                <X className="h-3.5 w-3.5" aria-hidden />
              </button>
            </div>
          ))}

          {photoFiles.length < 3 && (
            <label
              htmlFor="support-ticket-photos"
              className="flex h-16 w-16 cursor-pointer flex-col items-center justify-center rounded-xl border border-dashed border-divider bg-bg-secondary text-text-secondary transition-colors hover:bg-surface hover:text-text focus-within:border-primary"
            >
              <Camera className="mb-0.5 h-5 w-5" aria-hidden />
              <span className="text-sm font-medium">Add photo</span>
              {/* sr-only (not `hidden`/display:none) keeps the input
                  keyboard-focusable; the wrapping label shows focus. */}
              <input
                id="support-ticket-photos"
                type="file"
                accept="image/jpeg,image/png,image/webp"
                multiple
                aria-label="Add photo"
                onChange={handleFileChange}
                className="sr-only"
              />
            </label>
          )}
        </div>
      </div>

      {photoUploadFailed && (
        <div
          role="alert"
          className="space-y-3 rounded-2xl border border-error/40 bg-error/5 p-4 text-sm text-text-secondary"
        >
          <p>
            Your photos couldn&apos;t be uploaded, so your ticket wasn&apos;t submitted. Your
            description and photos are still here — try again, or submit without photos.
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={isSubmitting}
              onClick={() => void submitTicket(false)}
              className="min-h-11 rounded-xl border border-divider bg-bg-secondary px-4 py-2 text-sm font-semibold text-text hover:bg-surface disabled:opacity-50"
            >
              Try again with photos
            </button>
            <button
              type="button"
              disabled={isSubmitting}
              onClick={() => void submitTicket(true)}
              className="min-h-11 rounded-xl bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground hover:bg-primary-hover disabled:opacity-50"
            >
              Submit without photos
            </button>
          </div>
        </div>
      )}

      {/* 5. Support-flow notice — honest generic copy (no unverifiable SLA guarantee) */}
      <div className="space-y-1.5 rounded-2xl border border-primary/20 bg-primary/5 p-4 text-sm text-text-secondary">
        <div className="flex items-center gap-1.5 font-semibold text-text">
          <Clock className="h-4 w-4 shrink-0 text-primary-text" aria-hidden />
          <span>How support works</span>
        </div>
        <p className="text-sm leading-relaxed text-text-secondary">
          Our store team is notified as soon as you submit. Track status and responses under Your
          Tickets below.
        </p>
      </div>

      {/* Action Buttons */}
      <div className="flex items-center justify-end gap-2.5 border-t border-divider pt-3">
        {onCancel && (
          <button
            type="button"
            onClick={onCancel}
            className="min-h-11 rounded-xl border border-divider bg-bg-secondary px-4 py-2 text-sm font-semibold text-text-secondary hover:text-text"
          >
            Cancel
          </button>
        )}

        <button
          type="submit"
          disabled={isSubmitting || description.trim().length < 10}
          className="min-h-11 rounded-xl bg-primary px-5 py-2.5 text-sm font-semibold text-primary-foreground shadow-md transition-colors hover:bg-primary-hover active:scale-95 cursor-pointer disabled:opacity-50"
        >
          {isSubmitting ? "Submitting…" : "Submit support ticket"}
        </button>
      </div>
    </form>
  );
}

export default CreateTicketForm;
