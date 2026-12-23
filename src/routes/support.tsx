import * as React from "react";
import { createFileRoute } from "@tanstack/react-router";
import {
  Phone,
  Mail,
  MessageCircle,
  MessageSquare,
  FileWarning,
  ChevronDown,
  Sparkles,
  Star,
  Plus,
  Clock,
  ShieldCheck,
} from "lucide-react";
import { AppShell } from "@/shared/layouts/AppShell";
import { AppCard } from "@/shared/components/common/AppCard";
import { AppBadge } from "@/shared/components/common/AppBadge";
import { AppButton } from "@/shared/components/common/AppButton";
import { TextField } from "@/shared/components/common/TextField";
import { Text } from "@/shared/components/common/Text";
import { BottomSheet } from "@/shared/components/common/BottomSheet";
import { EmptyState } from "@/shared/components/feedback/EmptyState";
import { cn } from "@/lib/utils";
import { useRovingRadioGroup } from "@/shared/a11y/useRovingRadioGroup";
import { isSafeTelNumber, isSafeEmail } from "@/shared/utils/urlSafety";
import { supportRepository } from "@/features/support/repositories/SupportRepository";
import {
  validateSupportSearch,
  buildPaymentTicketDescription,
} from "@/features/support/utils/supportSearch";
import { useCustomerTickets } from "@/features/support/hooks/useCustomerTickets";
import { CreateTicketForm } from "@/features/support/components/CreateTicketForm";
import { TicketListAccordion } from "@/features/support/components/TicketListAccordion";
import { useOrdersStore } from "@/features/orders";
import { useAuthStore, selectIsAuthenticated } from "@/features/auth/state/authStore";
import { useStoreSelection } from "@/features/stores/state/storeStore";
import { useAppConfig } from "@/core/state/appConfigStore";
import type { Order } from "@/features/orders";
import type { FaqItem, IssueCategory, SupportChannel } from "@/features/support/models";
import { toast } from "sonner";
import { toUserMessage } from "@/core/errors/userMessages";

export const Route = createFileRoute("/support")({
  head: () => ({
    meta: [
      { title: "Help & support — Burgonomics" },
      {
        name: "description",
        content: "Get help with your order, contact the restaurant or browse FAQs.",
      },
    ],
  }),
  // Shared validator: safe `ticketId` (push/inbox deep link, expands that
  // ticket) plus the MT-08 `orderId` (tracking page, preselects that order).
  validateSearch: validateSupportSearch,
  component: Page,
});

const ICONS: Record<SupportChannel["kind"], typeof Phone> = {
  call: Phone,
  email: Mail,
  whatsapp: MessageCircle,
  chat: MessageSquare,
  form: FileWarning,
  ai: Sparkles,
};

/**
 * Stable empty reference for the guest/unauthenticated order-id selector.
 * A fresh `[]` per snapshot would make getSnapshot unstable and loop React
 * into error #185 (same reason the selector below subscribes to `ids`).
 */
const NO_ORDER_IDS: string[] = [];

function Page() {
  // Deep link from the payment failure panel (paid-but-no-order): open the
  // ticket drawer prefilled with the payment id so the customer never has to
  // retype it — and support gets the one field they need to trace the money.
  const search = Route.useSearch();
  // A payment-failure deep link carries the gateway payment id AND the failure
  // the customer saw (`message`, W7-R1-F7). Either one is enough to open the
  // prefilled drawer — a gateway-init failure may have no payment id at all.
  const paymentContext = search.topic === "payment" ? search : null;
  const paymentPrefill =
    paymentContext && (paymentContext.paymentId || paymentContext.message) ? paymentContext : null;
  const paymentTicketDescription = buildPaymentTicketDescription(search);
  // FAQs, channels and categories are LOCAL app data (features/support/data):
  // there is no /v1/support/* route, and they cannot fail, so there is no
  // loading and no error state for them. Only genuinely remote work (tickets,
  // feedback) keeps error handling.
  const faqs: FaqItem[] = React.useMemo(() => {
    const res = supportRepository.listFaqs();
    return res.success ? res.data : [];
  }, []);
  const channels: SupportChannel[] = React.useMemo(() => {
    const res = supportRepository.listChannels();
    return res.success ? res.data : [];
  }, []);
  const [faqQuery, setFaqQuery] = React.useState("");
  // `?orderId=` (MT-08) also opens the drawer, preselected to that order.
  const [openTicket, setOpenTicket] = React.useState(!!paymentPrefill || !!search.orderId);
  const [openFeedback, setOpenFeedback] = React.useState(false);
  // Arriving on /support already mounted (e.g. a notification deep link while
  // this page is open) must still open the drawer: the useState initializer
  // above only sees the search params present at first mount. Re-open only
  // when the deep-link target actually changes, so closing the drawer does
  // not make it bounce straight back on the next render.
  const deepLinkKey = paymentPrefill
    ? `pay:${paymentPrefill.paymentId ?? ""}:${paymentPrefill.message ?? ""}`
    : search.orderId
      ? `order:${search.orderId}`
      : null;
  const handledDeepLinkRef = React.useRef(deepLinkKey);
  React.useEffect(() => {
    if (deepLinkKey === handledDeepLinkRef.current) return;
    handledDeepLinkRef.current = deepLinkKey;
    if (deepLinkKey) setOpenTicket(true);
  }, [deepLinkKey]);

  const { tickets, createTicket, replyToTicket, isSubmitting, listError, refresh } =
    useCustomerTickets();

  // Refetch tickets after a genuine reconnect (epoch bumps only on an
  // observed-offline → online transition) instead of serving the stale
  // offline list until remount.
  const reconnectEpoch = useAppConfig((s) => s.reconnectEpoch);
  const seenReconnectEpochRef = React.useRef(reconnectEpoch);
  React.useEffect(() => {
    if (seenReconnectEpochRef.current === reconnectEpoch) return;
    seenReconnectEpochRef.current = reconnectEpoch;
    void refresh();
  }, [reconnectEpoch, refresh]);
  // NOTE: never subscribe with selectAllOrders here — it derives a fresh
  // array per snapshot, which never stabilizes getSnapshot and loops
  // React into error #185. Subscribe to the stable `ids` ref instead.
  //
  // The orders cache holds addresses, phones and item history, and the
  // GUEST scope is the legacy unscoped key (a previous session's orders may
  // still be in it). Support stays reachable to guests, but the order context
  // is only exposed to a verified session: a guest / signed-out / expired
  // session gets no ids, so the ticket form can neither list nor preselect
  // any order. Same single definition of "authenticated" as the guards.
  const isAuthenticated = useAuthStore(selectIsAuthenticated);
  const orderIds = useOrdersStore((s) => (isAuthenticated ? s.ids : NO_ORDER_IDS));
  const pastOrders: Order[] = React.useMemo(() => {
    if (orderIds.length === 0) return [];
    const st = useOrdersStore.getState();
    return orderIds.map((id) => st.byId[id]).filter(Boolean) as Order[];
  }, [orderIds]);
  // A deep link may carry `?orderId=`; never hand it to the form for a guest
  // (the form renders a preselected option even when the order is not cached).
  const preselectedOrderId = isAuthenticated ? search.orderId : undefined;
  // No active store must not dead-end ticket creation: the form offers the
  // selected order's branchId, or this picker (recent + directory stores;
  // past-order snapshots are added by the form itself).
  const activeStore = useStoreSelection((s) => s.activeStore);
  const directoryStores = useStoreSelection((s) => s.stores);
  const recentStores = useStoreSelection((s) => s.recentStores);
  const pickerStores = React.useMemo(
    () => [...recentStores, ...directoryStores].map((s) => ({ id: s.id, name: s.name })),
    [recentStores, directoryStores],
  );

  const filteredFaqs: FaqItem[] = React.useMemo(() => {
    // Every whitespace-separated term must appear somewhere in the item
    // (AND across fields), so "gst refunds" matches an item whose question
    // mentions GST and whose answer mentions refunds. A whole-phrase
    // substring test found nothing for that natural multi-word query.
    const terms = faqQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (terms.length === 0) return faqs;
    return faqs.filter((f) => {
      const haystack = `${f.question} ${f.answer} ${f.category ?? ""}`.toLowerCase();
      return terms.every((term) => haystack.includes(term));
    });
  }, [faqs, faqQuery]);

  const handleTicketSubmit = async (payload: any) => {
    const res = await createTicket(payload);
    if (res.success) {
      setOpenTicket(false);
    }
    // Returned so the form can keep its state (and photos) on a typed
    // PHOTO_UPLOAD_FAILED and offer an explicit submit-without-photos path.
    return res;
  };

  return (
    <AppShell title="Help & Support" backTo="/profile" showTabs showTopBar>
      <div className="mx-auto max-w-[560px] space-y-6 px-4 pb-20 pt-4">
        {/* Support & SLA Guarantee Banner */}
        <div className="space-y-3 rounded-3xl border border-divider bg-surface p-5 shadow-sm">
          <div className="flex items-center gap-3">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary-text">
              <ShieldCheck className="h-5 w-5" aria-hidden />
            </span>
            <span className="type-title-large text-text">Burgonomics Customer Care</span>
          </div>
          <p className="text-base leading-relaxed text-text-secondary">
            Need help with your meal or delivery? Send a ticket below and our support team will get
            back to you — track its status right on this page. For urgent help, contact the store
            directly.
          </p>
          <button
            type="button"
            onClick={() => setOpenTicket(true)}
            className="flex min-h-11 w-full items-center justify-center gap-2 rounded-2xl bg-primary py-3 text-base font-semibold text-primary-foreground shadow-sm transition-colors hover:bg-primary-hover active:scale-[0.99] cursor-pointer"
          >
            <Plus className="h-4 w-4" aria-hidden />
            <span>Raise support ticket</span>
          </button>
        </div>

        {/* Live Support Tickets Accordion */}
        <section className="space-y-3">
          <div className="flex items-center justify-between">
            <Text variant="titleMedium" className="font-semibold">
              Your Active &amp; Past Tickets ({tickets.length})
            </Text>
          </div>
          {/* A failed read must never render as "No tickets yet": that would
              tell the customer their tickets are gone when the load failed. But
              it must not HIDE the saved copy either - the cached rows are what
              an offline cold start has, so a non-empty cache renders as stale
              with a banner + Retry; only an empty cache shows the error state. */}
          {listError && tickets.length > 0 && (
            <div
              role="alert"
              className="flex flex-col gap-2 rounded-2xl border border-amber-500/40 bg-amber-500/10 p-3 text-sm"
            >
              <span className="font-medium">Showing saved tickets - a refresh failed.</span>
              <span className="text-xs opacity-80">{listError}</span>
              <button
                type="button"
                onClick={() => void refresh()}
                className="min-h-11 self-start rounded-xl border border-current px-3 py-1.5 text-xs font-semibold cursor-pointer"
              >
                Try Again
              </button>
            </div>
          )}
          {listError && tickets.length === 0 ? (
            <EmptyState
              title="Couldn't load your tickets"
              description={listError}
              actionLabel="Try Again"
              onAction={() => void refresh()}
            />
          ) : (
            <TicketListAccordion
              // initialOpenId is only honoured on mount, so a ticketId deep
              // link arriving while this page is mounted needs a remount
              // (same pattern as the ticket form's key below).
              key={search.ticketId ?? "tickets"}
              tickets={tickets}
              initialOpenId={search.ticketId}
              onOpenNewTicket={() => setOpenTicket(true)}
              // POST /tickets/message requires a verified session: guests get
              // an honest sign-in prompt instead of a failing composer.
              canReply={isAuthenticated}
              onReply={replyToTicket}
            />
          )}
        </section>

        {/* Direct Contact Channels — local APP values + in-app ticketing.
            Only real configured values are listed; a channel with no value in
            APP is omitted rather than invented. */}
        <section className="space-y-3">
          <Text variant="titleMedium" className="font-semibold">
            Direct Contact Channels
          </Text>
          {channels.length === 0 ? (
            <EmptyState
              title="Raise a ticket in the app"
              description="Contact details aren't configured yet. You can still raise a support ticket above and track the reply here."
            />
          ) : (
            <ul className="space-y-2">
              {channels.map((c) => (
                <li key={c.id}>
                  <ChannelRow channel={c} onRaiseTicket={() => setOpenTicket(true)} />
                </li>
              ))}
            </ul>
          )}
        </section>

        {/* DPDP escalation notice — mirrors the Grievance Redressal page. */}
        <div className="space-y-2 rounded-3xl border border-divider bg-surface p-5">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-5 w-5 text-primary-text" aria-hidden />
            <h3 className="type-title-large text-text">Data-protection escalation</h3>
          </div>
          <p className="text-sm leading-relaxed text-text-secondary">
            If a grievance about your personal data remains unresolved after contacting us (see
            Privacy &amp; data requests above), you may complain to the Data Protection Board of
            India under the Digital Personal Data Protection Act, 2023.
          </p>
        </div>

        {/* Share Feedback */}
        <div className="space-y-3 rounded-3xl border border-divider bg-surface p-5">
          <div className="flex items-center justify-between gap-3">
            <div className="space-y-1">
              <h3 className="type-title-large text-text">Share store feedback</h3>
              <p className="text-sm leading-relaxed text-text-secondary">
                Rate your food, service, or suggest a new burger flavour.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setOpenFeedback(true)}
              className="min-h-11 shrink-0 rounded-xl border border-divider bg-surface px-4 py-2 text-sm font-semibold text-text transition-colors hover:bg-bg-secondary cursor-pointer"
            >
              Feedback
            </button>
          </div>
        </div>

        {/* FAQs */}
        <section className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <Text variant="titleMedium" className="font-semibold">
              Frequently Asked Questions
            </Text>
          </div>
          {faqs.length > 0 && (
            <label className="flex h-12 items-center gap-2 rounded-2xl border border-divider bg-surface px-4 focus-within:border-primary">
              <input
                type="search"
                value={faqQuery}
                onChange={(e) => setFaqQuery(e.target.value)}
                placeholder="Search FAQs (e.g. refund, delivery fee, GST)…"
                aria-label="Search frequently asked questions"
                className="flex-1 bg-transparent text-base text-text outline-none placeholder:text-text-secondary"
              />
            </label>
          )}
          {faqs.length === 0 ? (
            <EmptyState
              title="No FAQs"
              description="Check back later — we're expanding our help center."
            />
          ) : filteredFaqs.length === 0 ? (
            <EmptyState
              title="No matching FAQs"
              description="Try a different word, or raise a ticket above and our team will answer directly."
            />
          ) : (
            <ul className="overflow-hidden rounded-3xl border border-divider bg-surface divide-y divide-divider">
              {filteredFaqs.map((f) => (
                <li key={f.id}>
                  <FaqAccordion item={f} />
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      {/* Create Support Ticket Drawer */}
      <BottomSheet
        open={openTicket}
        onOpenChange={setOpenTicket}
        title="Report an Issue"
        description="Your ticket is sent to our support team — track it under Your Tickets below. For urgent help, contact the store directly."
      >
        <CreateTicketForm
          key={
            paymentPrefill
              ? `pay-${paymentPrefill.paymentId ?? "no-id"}`
              : search.orderId
                ? `order-${search.orderId}`
                : "blank"
          }
          orders={pastOrders}
          preselectedOrderId={preselectedOrderId}
          // Payment deep link without an orderId: the payment may predate
          // any order, so never preselect the most recent unrelated order.
          noOrderPreselection={search.topic === "payment" && !search.orderId}
          stores={pickerStores}
          hasActiveStore={!!activeStore}
          isSubmitting={isSubmitting}
          onSubmit={handleTicketSubmit}
          onCancel={() => setOpenTicket(false)}
          initialCategory={paymentPrefill ? "PAYMENT_ISSUE" : undefined}
          initialDescription={paymentTicketDescription}
        />
      </BottomSheet>

      {/* Share Feedback Drawer */}
      <BottomSheet
        open={openFeedback}
        onOpenChange={setOpenFeedback}
        title="Share your feedback"
        description="How was your experience with Burgonomics?"
      >
        <FeedbackForm onSubmitted={() => setOpenFeedback(false)} />
      </BottomSheet>
    </AppShell>
  );
}

function ChannelRow({
  channel,
  onRaiseTicket,
}: {
  channel: SupportChannel;
  onRaiseTicket: () => void;
}) {
  const Icon = ICONS[channel.kind] ?? MessageSquare;
  // Loop 19/120: masked fixture values (e.g. "+911****3123") must never
  // become tappable tel: links. Loop 20/120: same for fixture emails.
  const callOk = channel.kind === "call" && !!channel.value && isSafeTelNumber(channel.value);
  const emailOk = channel.kind === "email" && !!channel.value && isSafeEmail(channel.value);
  // WhatsApp needs an E.164 number inside a wa.me URL. The old code used the
  // raw "+91 63576 80401" as the href, which resolves as an invalid relative
  // path instead of opening WhatsApp.
  const whatsappDigits =
    channel.kind === "whatsapp" ? (channel.value ?? "").replace(/\D/g, "") : "";
  const whatsappOk = whatsappDigits.length >= 10 && whatsappDigits.length <= 15;
  const href = callOk
    ? `tel:${channel.value}`
    : emailOk
      ? `mailto:${channel.value}`
      : whatsappOk
        ? `https://wa.me/${whatsappDigits}`
        : undefined;

  // Primary in-app channel (`kind: "form"`): no external href exists, so it
  // must act in-app — tapping it opens the ticket drawer. Previously it
  // rendered as a dead, disabled-looking div.
  if (channel.kind === "form" && channel.available) {
    return (
      <button
        type="button"
        onClick={onRaiseTicket}
        className="flex min-h-11 w-full cursor-pointer items-center gap-3 rounded-2xl border border-divider bg-surface p-4 text-left text-text transition-colors hover:border-primary hover:bg-bg-secondary"
      >
        <div className="grid h-10 w-10 flex-none place-items-center rounded-xl bg-primary text-primary-foreground">
          <Icon className="h-5 w-5" aria-hidden />
        </div>
        <div className="min-w-0 flex-1">
          <span className="text-sm font-semibold break-words">{channel.label}</span>
          {channel.helper && (
            <span className="block text-sm leading-relaxed text-text-secondary break-words">
              {channel.helper}
            </span>
          )}
        </div>
      </button>
    );
  }

  const disabled = !channel.available || !href;
  const Wrapper: React.ElementType = href && !disabled ? "a" : "div";

  return (
    <Wrapper
      href={href}
      target={channel.kind === "whatsapp" ? "_blank" : undefined}
      rel={channel.kind === "whatsapp" ? "noreferrer noopener" : undefined}
      className={cn(
        "flex min-h-11 items-center gap-3 rounded-2xl border border-divider bg-surface p-4 transition-colors text-text",
        disabled ? "opacity-70" : "hover:border-primary hover:bg-bg-secondary",
      )}
      aria-disabled={disabled || undefined}
    >
      <div className="grid h-10 w-10 flex-none place-items-center rounded-xl bg-primary text-primary-foreground">
        <Icon className="h-5 w-5" aria-hidden />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="text-sm font-semibold break-words">{channel.label}</span>
          {!channel.available && <AppBadge tone="neutral">Soon</AppBadge>}
        </div>
        {channel.helper && (
          <span className="block text-sm leading-relaxed text-text-secondary break-words">
            {channel.helper}
          </span>
        )}
      </div>
    </Wrapper>
  );
}

function FaqAccordion({ item }: { item: FaqItem }) {
  const [open, setOpen] = React.useState(false);
  // APG disclosure pattern: aria-expanded alone doesn't tell AT (or keyboard
  // users tabbing into the panel) which region this button controls.
  const uid = React.useId().replace(/:/g, "");
  const buttonId = `faq-${uid}-button`;
  const panelId = `faq-${uid}-panel`;
  return (
    <div>
      <button
        type="button"
        id={buttonId}
        aria-controls={panelId}
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex min-h-11 w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-bg-secondary"
      >
        <div className="min-w-0 flex-1">
          <span className="block text-sm font-semibold text-text break-words">{item.question}</span>
          {item.category && (
            <span className="type-label-medium text-text-secondary">{item.category}</span>
          )}
        </div>
        <ChevronDown
          className={cn(
            "h-4 w-4 flex-none text-text-secondary transition-transform",
            open && "rotate-180",
          )}
          aria-hidden
        />
      </button>
      {open && (
        <div id={panelId} role="region" aria-labelledby={buttonId} className="px-4 pb-4">
          <p className="text-sm leading-relaxed text-text-secondary">{item.answer}</p>
        </div>
      )}
    </div>
  );
}

function FeedbackForm({ onSubmitted }: { onSubmitted: () => void }) {
  const [rating, setRating] = React.useState(0);
  const [comment, setComment] = React.useState("");
  const [suggestion, setSuggestion] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  // APG radio contract: one Tab stop for the group; Arrow/Home/End move
  // selection and focus together (a native button per star would otherwise
  // put all five in the Tab order with dead arrow keys).
  const ratingGroup = useRovingRadioGroup(
    [1, 2, 3, 4, 5].map((n) => ({ id: String(n) })),
    rating > 0 ? String(rating) : null,
    (id) => setRating(Number(id)),
  );

  // Synchronous guard: `busy` flips only on re-render, so a same-tick
  // double submit must not post the same feedback twice.
  const submittingRef = React.useRef(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingRef.current) return;
    setError(null);
    if (rating < 1) {
      setError("Please tap a star to rate your experience.");
      return;
    }
    submittingRef.current = true;
    setBusy(true);
    try {
      const res = await supportRepository.submitFeedback({
        rating,
        comment: comment.trim() || undefined,
        suggestion: suggestion.trim() || undefined,
      });
      if (!res.success) {
        // P1-13: `submitFeedback` fails with raw exception text in the message.
        console.error("[support] feedback submit failed:", res.error);
        setError(toUserMessage(res));
        return;
      }
      toast.success("Thanks for the feedback!");
      setRating(0);
      setComment("");
      setSuggestion("");
      onSubmitted();
    } catch (err) {
      // A thrown (not envelope-returned) failure must still surface inline and
      // release the submit button — otherwise busy sticks true forever and the
      // sheet is a dead end with an unhandled rejection.
      console.error("[support] feedback submit failed:", err);
      setError(toUserMessage(err));
    } finally {
      submittingRef.current = false;
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="space-y-4">
      <fieldset>
        <legend className="type-label-large text-text">Your rating</legend>
        <div
          role="radiogroup"
          aria-label="Rate your experience"
          onKeyDown={ratingGroup.handleGroupKeyDown}
          className="mt-2 flex items-center gap-1"
        >
          {[1, 2, 3, 4, 5].map((n) => {
            const filled = n <= rating;
            return (
              <button
                key={n}
                type="button"
                role="radio"
                aria-checked={rating === n}
                tabIndex={ratingGroup.tabIndexFor(String(n))}
                data-roving-value={String(n)}
                aria-label={`${n} star${n === 1 ? "" : "s"}`}
                onClick={() => setRating(n)}
                className="grid h-11 w-11 place-items-center rounded-full transition-transform active:scale-90"
              >
                <Star
                  className={cn(
                    "h-7 w-7 transition-colors",
                    filled ? "fill-accent text-accent" : "text-text-secondary",
                  )}
                  aria-hidden
                />
              </button>
            );
          })}
        </div>
      </fieldset>
      <label className="flex flex-col gap-1.5">
        <span className="type-label-large text-text-secondary">Comment</span>
        <textarea
          value={comment}
          onChange={(e) => setComment(e.target.value.slice(0, 500))}
          rows={3}
          placeholder="What did you love or dislike?"
          className="rounded-2xl border border-divider bg-bg-secondary px-4 py-3 text-base leading-relaxed text-text placeholder:text-text-secondary outline-none focus:border-primary"
        />
      </label>
      <label className="flex flex-col gap-1.5">
        <span className="type-label-large text-text-secondary">Suggestion (optional)</span>
        <textarea
          value={suggestion}
          onChange={(e) => setSuggestion(e.target.value.slice(0, 500))}
          rows={2}
          placeholder="Anything we should build next?"
          className="rounded-2xl border border-divider bg-bg-secondary px-4 py-3 text-base leading-relaxed text-text placeholder:text-text-secondary outline-none focus:border-primary"
        />
      </label>
      {error && (
        <div role="alert">
          <Text variant="bodyMedium" tone="error">
            {error}
          </Text>
        </div>
      )}
      <AppButton type="submit" fullWidth loading={busy}>
        Send feedback
      </AppButton>
    </form>
  );
}
