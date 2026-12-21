/**
 * A6-c11 item 5 / P2-2 — how the receipt popup actually prints.
 *
 * On the web `window.print()` is the whole story. Inside the Android shell the
 * receipt is rendered in a `WebView` hosted by a `Dialog` (MainActivity
 * `openPopup`), and `window.print()` there is a documented NO-OP. The native
 * shell therefore injects a `BurgonomicsPrint` JavascriptInterface on the popup
 * that hands the WebView to Android's `PrintManager`
 * (`createPrintDocumentAdapter`), which is what offers "Save as PDF" and the
 * printer list. The print path prefers that bridge and falls back to
 * `window.print()` only when it is absent — i.e. on the web build.
 *
 * P2-2 (2026-12-21 customer audit): the popup used to carry an inline
 * `<script>` and an `onclick=` attribute. The app's CSP is `script-src` without
 * `'unsafe-inline'`, so both were blocked and the receipt's print button did
 * nothing on the hosted web build. The opener now writes plain markup and wires
 * the button with `addEventListener` (and the automatic print with a timer)
 * after `document.write`; no inline script or handler is shipped.
 */

/** Name of the JavascriptInterface the Android shell adds to the popup. */
export const NATIVE_PRINT_BRIDGE = "BurgonomicsPrint";

/** Id of the receipt's own "Print / Save as PDF" control. */
export const RECEIPT_PRINT_BUTTON_ID = "bgn-print";

/** The popup surface the print path reads: its bridge (native) and print(). */
type ReceiptWindow = Window & {
  [NATIVE_PRINT_BRIDGE]?: { print?: () => void } | undefined;
};

/**
 * Print the receipt shown in `win`: the native bridge first, `window.print()`
 * as the web fallback. Returns whether a path was taken without throwing.
 */
export function printReceiptWindow(win: ReceiptWindow | null | undefined): boolean {
  if (!win) return false;
  try {
    const bridge = win[NATIVE_PRINT_BRIDGE];
    if (bridge && typeof bridge.print === "function") {
      bridge.print();
      return true;
    }
  } catch {
    // A missing or throwing bridge falls through to the web path.
  }
  try {
    win.print();
    return true;
  } catch {
    return false;
  }
}

/**
 * Wire the receipt popup AFTER its HTML is written. Runs in the opener, so the
 * popup needs no inline script: the toolbar button gets a DOM click listener
 * and the receipt prints once automatically (`autoPrintDelayMs: null` disables
 * that, e.g. in tests).
 */
export function wireReceiptPrint(
  win: ReceiptWindow | null | undefined,
  opts: { autoPrintDelayMs?: number | null } = {},
): void {
  if (!win) return;
  const button = win.document.getElementById(RECEIPT_PRINT_BUTTON_ID);
  button?.addEventListener("click", () => {
    printReceiptWindow(win);
  });
  const delay = opts.autoPrintDelayMs === undefined ? 400 : opts.autoPrintDelayMs;
  if (delay !== null) {
    setTimeout(() => {
      printReceiptWindow(win);
    }, delay);
  }
}
