import * as React from "react";
import { Link, useLocation } from "@tanstack/react-router";
import { ChevronDown, Plus, Send } from "lucide-react";
import { AppBadge } from "@/shared/components/common/AppBadge";
import { EmptyState } from "@/shared/components/feedback/EmptyState";
import { cn } from "@/lib/utils";
import type { CustomerTicket } from "@/features/support/hooks/useCustomerTickets";
import type { TicketMessage } from "@/features/support/services/ticketReads";
import type { ApiResult } from "@/core/network/http";
import { toUserMessage } from "@/core/errors/userMessages";

interface Props {
  tickets: CustomerTicket[];
  onOpenNewTicket: () => void;
  /**
   * Ticket id to expand on mount — the push `data.ticketId` deeplink target
   * (`/support?ticketId=<id>`). Matched by id only; never by subject.
   */
  initialOpenId?: string;
  /**
   * Whether a verified session can reply. POST /tickets/message requires auth,
   * so guests get an honest sign-in prompt instead of a failing composer.
   * Defaults to false (fail closed).
   */
  canReply?: boolean;
  /**
   * Posts a reply through the ticket hook (which appends the stored message to
   * the thread). Absent means no composer is offered.
   */
  onReply?: (ticketId: string, text: string) => Promise<ApiResult<TicketMessage>>;
}

/**
 * TicketListAccordion — renders the customer's real tickets
 * (local + backend-synced via useCustomerTickets). Expandable rows show
 * status, escalation level, and any manager response. Empty state offers
 * the new-ticket action — never seeded demo tickets.
 */
export const TicketListAccordion = React.memo(function TicketListAccordion({
  tickets,
  onOpenNewTicket,
  initialOpenId,
  canReply = false,
  onReply,
}: Props) {
  const [openId, setOpenId] = React.useState<string | null>(initialOpenId ?? null);

  const deepLinkConsumed = React.useRef(false);
  // Late-arriving server tickets: expand the deeplink target once it lands
  // (once only — a later refresh must not undo the user collapsing it).
  React.useEffect(() => {
    if (!deepLinkConsumed.current && initialOpenId && tickets.some((t) => t.id === initialOpenId)) {
      deepLinkConsumed.current = true;
      setOpenId(initialOpenId);
    }
  }, [initialOpenId, tickets]);

  if (tickets.length === 0) {
    return (
      <EmptyState
        title="No tickets yet"
        description="Raise a ticket and track its status here."
        actionLabel="Raise a ticket"
        onAction={onOpenNewTicket}
      />
    );
  }

  return (
    <ul className="space-y-2">
      {tickets.map((t) => {
        const open = openId === t.id;
        const messages = t.messages ?? [];
        return (
          <li key={t.id} className="overflow-hidden rounded-2xl border border-divider bg-surface">
            <button
              type="button"
              aria-expanded={open}
              onClick={() => setOpenId(open ? null : t.id)}
              className="flex min-h-11 w-full items-center justify-between gap-3 p-4 text-left cursor-pointer"
            >
              <div className="min-w-0">
                <p className="text-sm font-semibold text-text break-words">
                  {t.ticketNumber} · {t.categoryLabel}
                </p>
                <p className="text-sm leading-relaxed text-text-secondary break-words">
                  {t.description}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <AppBadge
                  tone={
                    t.status === "RESOLVED"
                      ? "success"
                      : t.status === "ESCALATED"
                        ? "warning"
                        : "neutral"
                  }
                >
                  {t.status.replace("_", " ")}
                </AppBadge>
                <ChevronDown
                  className={cn(
                    "h-4 w-4 text-text-secondary transition-transform",
                    open && "rotate-180",
                  )}
                  aria-hidden
                />
              </div>
            </button>
            {open && (
              <div className="space-y-2 border-t border-divider px-4 py-3.5 text-sm leading-relaxed text-text-secondary">
                <p>Opened {new Date(t.createdAt).toLocaleString()}</p>
                {t.orderShortCode && <p>Order: {t.orderShortCode}</p>}
                {t.priority === "urgent" && (
                  <p className="font-semibold text-warning">Marked urgent</p>
                )}
                {messages.length > 0 ? (
                  <div className="space-y-3" aria-label="Ticket conversation">
                    {messages.map((m) => (
                      <div key={m.id} className="space-y-1">
                        <p className="type-caption font-medium text-text-secondary">
                          {m.authorRole === "customer" ? "You" : m.authorName} ·{" "}
                          {new Date(m.at).toLocaleString()}
                        </p>
                        <p
                          className={
                            m.authorRole === "customer"
                              ? "rounded-xl bg-bg-secondary p-3 text-text"
                              : "rounded-xl border border-divider p-3 text-text"
                          }
                        >
                          {m.text}
                        </p>
                      </div>
                    ))}
                  </div>
                ) : t.managerResponse ? (
                  <p className="rounded-xl bg-bg-secondary p-3 text-text">{t.managerResponse}</p>
                ) : (
                  <p>No response yet — the store team has been notified.</p>
                )}
                {messages.length > 0 && t.managerResponse && (
                  <p className="rounded-xl bg-bg-secondary p-3 text-text">{t.managerResponse}</p>
                )}
                {t.resolvedAt && <p>Resolved {new Date(t.resolvedAt).toLocaleString()}</p>}
                {canReply ? (
                  onReply ? (
                    <TicketReplyComposer ticketId={t.id} onReply={onReply} />
                  ) : null
                ) : (
                  <GuestReplyPrompt />
                )}
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
});

/**
 * In-thread reply box for the expanded ticket row. Posts through the hook's
 * replyToTicket (POST /tickets/message) and:
 * - clears the draft only after a confirmed success (the thread itself is
 *   appended by the hook, so the reply shows immediately),
 * - keeps the draft and shows the error on failure,
 * - blocks a double submit synchronously (a ref, because a second click can
 *   land before the `sending` state re-renders).
 */
function TicketReplyComposer({
  ticketId,
  onReply,
}: {
  ticketId: string;
  onReply: (ticketId: string, text: string) => Promise<ApiResult<TicketMessage>>;
}) {
  const [draft, setDraft] = React.useState("");
  const [sending, setSending] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const sendingRef = React.useRef(false);
  const inputId = `ticket-reply-${ticketId}`;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = draft.trim();
    if (!text || sendingRef.current) return;
    sendingRef.current = true;
    setSending(true);
    setError(null);
    try {
      const res = await onReply(ticketId, text);
      if (!res.success) {
        setError(toUserMessage(res));
        return;
      }
      setDraft("");
    } catch {
      // A thrown transport failure is still a failure: keep the draft.
      setError("We couldn't send your reply. Please try again.");
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  return (
    <form onSubmit={submit} className="space-y-2 border-t border-divider pt-3">
      <label htmlFor={inputId} className="block type-label-large text-text">
        Reply to this ticket
      </label>
      <textarea
        id={inputId}
        value={draft}
        rows={3}
        maxLength={2000}
        onChange={(e) => setDraft(e.target.value)}
        placeholder="Write a reply to the support team…"
        className="w-full rounded-2xl border border-divider bg-bg-secondary px-4 py-3 text-base leading-relaxed text-text placeholder:text-text-secondary focus:border-primary focus:outline-none"
      />
      {error && (
        <p role="alert" className="text-sm text-error">
          {error}
        </p>
      )}
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm text-text-secondary">{draft.trim().length}/2000</span>
        <button
          type="submit"
          disabled={sending || draft.trim().length === 0}
          className="flex min-h-11 items-center gap-1.5 rounded-xl bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground transition-colors hover:bg-primary-hover disabled:opacity-50 cursor-pointer"
        >
          <Send className="h-4 w-4" aria-hidden />
          {sending ? "Sending…" : "Send reply"}
        </button>
      </div>
    </form>
  );
}

/**
 * Guests can READ cached tickets but POST /tickets/message requires a verified
 * session, so offer an honest sign-in path instead of a composer that would
 * always fail. There is no guest reply endpoint.
 */
function GuestReplyPrompt() {
  const location = useLocation();
  // Router-serialised search (`?ticketId=…&orderId=…`) so sign-in returns to
  // the same expanded ticket instead of dropping back to bare `/support`.
  const redirect = location.searchStr ? `/support${location.searchStr}` : "/support";
  return (
    <div className="space-y-1 border-t border-divider pt-3">
      <p className="font-medium text-text">Sign in to reply</p>
      <p className="text-sm leading-relaxed text-text-secondary">
        Replies need a verified account so the store team can match them to your ticket.
      </p>
      <Link
        to="/auth/login"
        search={{ redirect }}
        className="inline-flex min-h-11 items-center text-sm font-semibold text-primary underline-offset-2 hover:underline"
      >
        Sign in with your mobile number
      </Link>
    </div>
  );
}

// Re-export the ticket shape for barrel consumers.
export type { CustomerTicket };
