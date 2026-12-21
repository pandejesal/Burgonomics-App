import React, { useState } from "react";
import { Download, FileText, CheckCircle2, Printer } from "lucide-react";
import { formatINR } from "@/core/utils/format";
import { APP, isUnsetRegistrationValue } from "@/core/constants/app";
import { GST_ADDED_AT_CHECKOUT_NOTE } from "@/shared/pricing/gstDisclosure";
import { orderTaxModel, resolveReceiptMoney } from "../utils/receiptMoney";
import { formatOrderTimestamp } from "../utils/orderDate";
import { RECEIPT_PRINT_BUTTON_ID, wireReceiptPrint } from "../utils/invoicePrint";
import type { Order } from "../models";

interface InvoiceDownloadButtonProps {
  order: Order;
  className?: string;
  variant?: "button" | "icon";
  /**
   * Owner-scoped fresh read, supplied by every production mount. A cash
   * collection can land after the order was cached; the receipt must reflect
   * it. When the read fails or does not return the order, ALL payment claims
   * are withheld rather than guessed from the cached copy.
   */
  refreshBeforePrint?: (order: Order) => Promise<Order | null>;
}

export function InvoiceDownloadButton({
  order,
  className = "",
  variant = "button",
  refreshBeforePrint,
}: InvoiceDownloadButtonProps) {
  const [isGenerating, setIsGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Loop: order/store/item strings are interpolated into raw HTML below.
  // Escape them (merchant data is trusted, but invoices get saved/shared).
  const esc = (v: unknown): string =>
    String(v ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");

  const handleDownloadInvoice = async () => {
    setIsGenerating(true);
    setError(null);

    let invoiceWindow: Window | null = null;
    try {
      // Open synchronously, inside the user gesture: a popup opened after an
      // awaited network read is routinely blocked by browsers.
      invoiceWindow = window.open("", "_blank");
      if (!invoiceWindow) {
        setError(
          "Receipt blocked by your browser popup blocker. Allow popups for this site, then try again.",
        );
        return;
      }

      let currentOrder = order;
      let refreshFailed = false;
      if (refreshBeforePrint) {
        try {
          const fresh = await refreshBeforePrint(order);
          if (fresh) currentOrder = fresh;
          else refreshFailed = true;
        } catch {
          refreshFailed = true;
        }
      }

      const shortOrder = currentOrder.shortCode || currentOrder.id.slice(-6).toUpperCase();
      // Garbage in -> no date line on the receipt at all (never "Invalid Date").
      const dateFormatted = formatOrderTimestamp(currentOrder.placedAt, (date) =>
        date.toLocaleString("en-IN", {
          dateStyle: "medium",
          timeStyle: "short",
        }),
      );

      // M8: money comes from integer paise stamped by the server and a matching
      // pricing breakdown — never a stale cart total or an uncollected tip.
      let money = resolveReceiptMoney(currentOrder);
      if (refreshFailed && money.source !== "cancelled") {
        // A failed fresh read cannot prove the current payment state. Withhold
        // every money claim, including "due", instead of printing cache fiction.
        // Cancellation is terminal and carries no claim, so it is kept as-is.
        money = {
          source: "unverified",
          totalLabel: "Payment status unconfirmed",
          total: null,
          rows: [],
          itemPrices: [],
        };
      }

      // Guarded: a corrupt/partial order doc without items must render an
      // empty table, never throw (?.map guards map, but .join on undefined
      // throws and leaves isGenerating stuck with a blank tab).
      // Repricing can leave unit prices stale: only print the Rate/Amount
      // columns when they still reconcile to the server's food subtotal.
      const itemsHtml = (currentOrder.items ?? [])
        .map((item, index) => {
          const price = money.itemPrices[index];
          return `
        <tr>
          <td style="padding: 8px 4px; border-bottom: 1px solid #e5e5e5;">${esc(item.name)}</td>
          <td style="padding: 8px 4px; border-bottom: 1px solid #e5e5e5; text-align: center;">${esc(item.quantity)}</td>
          ${
            price
              ? `<td style="padding: 8px 4px; border-bottom: 1px solid #e5e5e5; text-align: right;">${formatINR(price.unitPaise / 100)}</td>
                 <td style="padding: 8px 4px; border-bottom: 1px solid #e5e5e5; text-align: right; font-weight: bold;">${formatINR(price.linePaise / 100)}</td>`
              : ""
          }
        </tr>
      `;
        })
        .join("");

      const rowsHtml = money.rows
        .map(
          (row) => `
          <div class="totals-row">
            <span>${esc(row.label)}</span>
            <span>${formatINR(row.amount)}</span>
          </div>
        `,
        )
        .join("");

      const invoiceContent = `
      <!DOCTYPE html>
      <html>
      <head>
        <title>Order Receipt - #${esc(shortOrder)}</title>
        <style>
          body { font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; color: #111; padding: 24px; max-width: 600px; margin: 0 auto; line-height: 1.4; }
          .header { border-bottom: 2px solid #0E4825; padding-bottom: 12px; margin-bottom: 16px; }
          .brand { color: #0E4825; font-size: 24px; font-weight: 900; letter-spacing: -0.5px; }
          .meta-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; font-size: 12px; margin-bottom: 16px; }
          table { width: 100%; border-collapse: collapse; font-size: 12px; margin-bottom: 16px; }
          th { background: #f4f4f4; padding: 8px 4px; text-align: left; font-weight: bold; border-bottom: 1px solid #ccc; }
          .totals { margin-left: auto; width: 260px; font-size: 12px; }
          .totals-row { display: flex; justify-content: space-between; padding: 4px 0; }
          .grand-total { border-top: 2px solid #111; font-size: 14px; font-weight: 900; color: #0E4825; padding-top: 6px; margin-top: 4px; }
          .tax-note { font-size: 10px; color: #666; text-align: right; margin-top: 4px; }
          .footer { margin-top: 24px; border-top: 1px dashed #ccc; padding-top: 12px; font-size: 10px; color: #666; text-align: center; }
          @media print { .no-print { display: none; } body { padding: 0; } }
        </style>
      </head>
      <body>
        <div class="no-print" style="margin-bottom: 16px; text-align: right;">
          <button id="${RECEIPT_PRINT_BUTTON_ID}" type="button" style="background: #0E4825; color: white; border: none; padding: 8px 16px; border-radius: 8px; font-weight: bold; cursor: pointer;">
            Print / Save as PDF
          </button>
        </div>

        <div class="header">
          <div class="brand">BURGONOMICS</div>
          <div style="font-size: 11px; color: #555;">${esc(APP.legalEntity)}</div>
          <div style="font-size: 10px; color: #777;">${esc(APP.registeredAddress)}${
            isUnsetRegistrationValue(APP.gstin) ? "" : ` · GSTIN ${esc(APP.gstin)}`
          }<br>This is an order receipt, not a GST tax invoice.</div>
        </div>

        <div class="meta-grid">
          <div>
            <strong>Receipt &amp; Order:</strong> #${esc(shortOrder)}<br>
            ${dateFormatted ? `<strong>Date & Time:</strong> ${esc(dateFormatted)}<br>` : ""}
            <strong>Fulfillment:</strong> ${esc(currentOrder.fulfillment).toUpperCase()}<br>
            <strong>Payment Mode:</strong> ${currentOrder.payment?.method ? esc(currentOrder.payment.method.toUpperCase()) : "—"}
          </div>
          <div>
            <strong>Store Outlet:</strong> ${esc(currentOrder.store?.name || "Burgonomics Outlet")}<br>
            <strong>Address:</strong> ${currentOrder.store?.address ? esc(currentOrder.store.address) : "—"}<br>
            <strong>Phone:</strong> ${currentOrder.store?.phone ? esc(currentOrder.store.phone) : "—"}
          </div>
        </div>

        <table>
          <thead>
            <tr>
              <th>Item Description</th>
              <th style="text-align: center;">Qty</th>
              ${money.itemPrices.length > 0 ? '<th style="text-align: right;">Rate</th>' : ""}
              ${money.itemPrices.length > 0 ? '<th style="text-align: right;">Amount</th>' : ""}
            </tr>
          </thead>
          <tbody>
            ${itemsHtml}
          </tbody>
        </table>

        <div class="totals">
          ${rowsHtml}
          <div class="totals-row grand-total">
            <span>${esc(money.totalLabel)}:</span>
            <span>${money.total === null ? "—" : formatINR(money.total)}</span>
          </div>
          <div class="tax-note">${
            // The note describes the ORDER's tax model, not whether a row was
            // printed: an exclusive order (added GST) keeps that note even when
            // its breakdown rows are withheld as unverified, and a legacy
            // inclusive order never claims GST was added.
            orderTaxModel(currentOrder) === "exclusive"
              ? GST_ADDED_AT_CHECKOUT_NOTE
              : "GST is already included in item prices and is not added again."
          }</div>
        </div>

        <div class="footer">
          Thank you for choosing Burgonomics! • For feedback &amp; support: ${esc(APP.supportEmail)}<br>
          This is a computer-generated order receipt. No physical signature required.
        </div>
      </body>
      </html>
    `;

      invoiceWindow.document.open();
      invoiceWindow.document.write(invoiceContent);
      invoiceWindow.document.close();
      try {
        // P2-2: no inline script/onclick (CSP blocks them); the opener wires
        // the print button and the automatic print here instead.
        wireReceiptPrint(invoiceWindow);
      } catch {
        // The receipt is already written. A popup without a scriptable DOM
        // must still display it rather than trip the error path below.
      }
    } catch {
      // Never leave a blank tab or a permanently disabled button behind.
      try {
        invoiceWindow?.close();
      } catch {
        // Closing the failed popup is best-effort; the error below is the signal.
      }
      setError("Could not prepare your receipt. Please try again.");
    } finally {
      setTimeout(() => {
        setIsGenerating(false);
      }, 600);
    }
  };

  const errorNotice = error ? (
    <span role="alert" className="type-caption font-medium text-error">
      {error}
    </span>
  ) : null;

  if (variant === "icon") {
    return (
      <>
        <button
          type="button"
          onClick={handleDownloadInvoice}
          disabled={isGenerating}
          title="Download order receipt"
          aria-label="Download order receipt"
          className={`grid h-11 w-11 place-items-center rounded-xl border border-divider bg-surface text-text transition-colors hover:bg-bg-secondary cursor-pointer disabled:opacity-50 ${className}`}
        >
          <Download className="h-4 w-4 text-primary-text" aria-hidden />
        </button>
        {errorNotice}
      </>
    );
  }

  return (
    <>
      <button
        type="button"
        onClick={handleDownloadInvoice}
        disabled={isGenerating}
        className={`inline-flex min-h-11 items-center gap-1.5 rounded-xl border border-divider bg-surface px-4 py-2 text-sm font-semibold text-text transition-colors hover:bg-bg-secondary cursor-pointer disabled:opacity-50 ${className}`}
      >
        <FileText className="h-3.5 w-3.5 text-primary-text" aria-hidden />
        <span>{isGenerating ? "Preparing receipt…" : "Download receipt"}</span>
      </button>
      {errorNotice}
    </>
  );
}

export default InvoiceDownloadButton;
