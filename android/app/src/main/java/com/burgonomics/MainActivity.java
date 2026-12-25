package com.burgonomics;

import android.app.Dialog;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.Message;
import android.print.PrintAttributes;
import android.print.PrintManager;
import android.view.KeyEvent;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebChromeClient;

public class MainActivity extends BridgeActivity {

    /** Name the receipt popup exposes to its own document as `window.BurgonomicsPrint`. */
    static final String PRINT_BRIDGE_NAME = "BurgonomicsPrint";

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        // Razorpay's web checkout opens bank and OTP pages with window.open. A WebView drops
        // those unless popups are enabled, and the payment then fails after the customer picks
        // a bank.
        WebView webView = getBridge().getWebView();
        WebSettings settings = webView.getSettings();
        settings.setSupportMultipleWindows(true);
        // Gesture-less window.open is REQUIRED on the bridge document, not a
        // convenience: Razorpay's checkout.js opens the bank / 3-D Secure page
        // from an async callback after the payment-method POST, so no user
        // gesture is left for Android to attach to. A gesture-only WebView
        // silently fails the payment after the customer picks a bank.
        // The blast radius is bounded by the handlers below, not by this flag:
        // every popup is routed through openPopup(), which hands http:, file:,
        // content: and app-link schemes to the OS, keeps only https in-popup,
        // and never exposes the BurgonomicsPrint bridge to a network page.
        // Pinned by scripts/validate-release-pipeline.test.cjs and
        // src/shared/platform/androidPopupGuard.test.ts.
        settings.setJavaScriptCanOpenWindowsAutomatically(true);
        webView.setWebChromeClient(
            new BridgeWebChromeClient(getBridge()) {
                @Override
                public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture, Message resultMsg) {
                    // Only a window opened by the app's own bridge WebView may
                    // ever carry the print bridge. A network popup that opens a
                    // nested window must not mint the JS interface for it.
                    return openPopup(view, resultMsg, view == getBridge().getWebView());
                }
            }
        );
    }

    /** Shows a popup full screen, keeping window.opener so it can report back to checkout. */
    private boolean openPopup(WebView parent, Message resultMsg, boolean allowPrintBridge) {
        final boolean mayExposePrintBridge = allowPrintBridge;
        final WebView popup = new WebView(this);
        WebSettings settings = popup.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setSupportMultipleWindows(true);
        // Nested windows inside a bank/OTP page (some issuers open a second
        // window from an async script), so the popup keeps automatic windows.
        // Everything it can reach still passes through the navigation policy
        // below: only https stays in-popup, everything else leaves the app or
        // is refused, and the print bridge is detached from network documents.
        settings.setJavaScriptCanOpenWindowsAutomatically(true);

        final Dialog dialog = new Dialog(this, android.R.style.Theme_Black_NoTitleBar_Fullscreen);
        dialog.setContentView(popup);
        dialog.setOnKeyListener(
            (d, keyCode, event) -> {
                if (keyCode != KeyEvent.KEYCODE_BACK || event.getAction() != KeyEvent.ACTION_UP) return false;
                if (popup.canGoBack()) popup.goBack();
                else d.dismiss();
                return true;
            }
        );
        dialog.setOnDismissListener(d -> popup.destroy());

        popup.setWebViewClient(
            new WebViewClient() {
                // Sticky: once any network/local-file navigation detaches the
                // print bridge, it is NEVER re-attached to this popup. Without
                // stickiness a hostile/network page could navigate the popup
                // back to about:/data: and regain window.BurgonomicsPrint.
                private boolean printBridgeDetached = false;

                @Override
                public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                    Uri url = request.getUrl();
                    String scheme = url.getScheme();
                    if ("https".equals(scheme)) {
                        // Google Maps belongs to another app. Enabling multiple windows sent
                        // every target="_blank" link (including the tracker's "Open in Google
                        // Maps") into this popup, where loading the web map left the customer
                        // on an in-app page instead of the Maps app. Hand off ONLY strict Maps
                        // URLs; Razorpay and bank pages must keep loading here so
                        // window.opener can still report the payment result.
                        if (isGoogleMapsUrl(url)) {
                            if (openExternally(url)) {
                                // The popup existed only to host this one link; leaving it up
                                // would strand the customer on a blank black screen when they
                                // came back from Maps. Razorpay flows never reach this branch.
                                dialog.dismiss();
                                return true;
                            }
                            // No Maps handler installed: fall through and load the link here
                            // so it still resolves visibly instead of leaving a blank popup.
                        }
                        return false;
                    }
                    if ("http".equals(scheme)) {
                        // Cleartext is never loaded inside the popup: bank and OTP pages
                        // are HTTPS, and an http: document is network-modifiable, so it
                        // must never share a WebView with the print bridge. The OS
                        // browser (or a viewer the user chose) handles it instead.
                        // Never falls through: loading it in-popup is not an option.
                        if (openExternally(url)) {
                            // The popup existed only to host this one link; leaving it
                            // up would strand the customer on a blank black screen
                            // when they came back from the browser.
                            dialog.dismiss();
                        } else {
                            // No app can handle it: say so instead of stranding the
                            // customer on a dead popup, then close it.
                            Toast.makeText(MainActivity.this, "No app can open this link", Toast.LENGTH_SHORT).show();
                            dialog.dismiss();
                        }
                        return true;
                    }
                    if (isInternalScheme(scheme)) {
                        // about:blank / data: / blob: / javascript: are how the popup itself
                        // boots (and how Razorpay's receipt window writes its content). Sending
                        // these to the OS would be wrong.
                        return false;
                    }
                    // UPI and bank app links belong to other apps. The popup
                    // existed only to host this one link, so it is closed either
                    // way: leaving it up strands the customer on a blank black
                    // screen (immediately when no app handles the scheme, and on
                    // return from the banking app otherwise).
                    if (openExternally(url)) {
                        dialog.dismiss();
                    } else {
                        Toast.makeText(MainActivity.this, "No app can open this link", Toast.LENGTH_SHORT).show();
                        dialog.dismiss();
                    }
                    return true;
                }

                @Override
                public void onPageStarted(WebView view, String url, Bitmap favicon) {
                    super.onPageStarted(view, url, favicon);
                    // The print bridge is attached lazily, never at creation: the
                    // receipt popup opens on about:blank (window.open("") plus a
                    // document.write, auto-printing 400 ms later), so it carries
                    // the bridge from its first page start. Payment popups open
                    // straight onto a network URL, so their first page start
                    // detaches (a no-op — it was never attached) and they never
                    // carry the bridge at all.
                    String scheme = url == null ? null : Uri.parse(url).getScheme();
                    if (!mayExposePrintBridge || printBridgeDetached || shouldDetachPrintBridge(scheme)) {
                        printBridgeDetached = true;
                        view.removeJavascriptInterface(PRINT_BRIDGE_NAME);
                    } else if (mayAttachPrintBridge(mayExposePrintBridge, scheme)) {
                        view.addJavascriptInterface(new ReceiptPrinter(view), PRINT_BRIDGE_NAME);
                    }
                }
            }
        );
        popup.setWebChromeClient(
            new WebChromeClient() {
                // Nested windows (the settings above keep automatic windows on
                // for bank/issuer pages) are routed through the SAME openPopup
                // policy: without this override the multiple-window flags were
                // inert -- a nested window.open() was silently refused -- and
                // the comment claimed support the code did not provide. Each
                // nested popup gets its own navigation allowlist (only https
                // stays in-popup) and its own dialog, dismissed by its own
                // onCloseWindow/back handling.
                @Override
                public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture, Message resultMsg) {
                    // Nested popups are never opened by the app's bridge
                    // WebView, so they never get the print bridge.
                    return openPopup(view, resultMsg, false);
                }

                @Override
                public void onCloseWindow(WebView window) {
                    dialog.dismiss();
                }
            }
        );
        // Receipt printing (A6-c11): `window.print()` is a no-op inside a plain
        // WebView, so the receipt page had a "Print / Save as PDF" button that
        // did nothing. The bridge hands this popup to Android's PrintManager.
        // Attached in onPageStarted above, only while the popup shows the local
        // receipt document (about:blank / data: / blob:) — never at creation,
        // so payment popups that open straight onto a network URL never carry
        // it, and stripped on the first network navigation as defence in depth.

        dialog.show();
        WebView.WebViewTransport transport = (WebView.WebViewTransport) resultMsg.obj;
        transport.setWebView(popup);
        resultMsg.sendToTarget();
        return true;
    }

    /**
     * Strict Google Maps hand-off allowlist, on primitives so it is unit
     * testable without an Android runtime.
     *
     * Only the two HTTPS Maps shapes this app produces are accepted:
     *   https://www.google.com/maps/...   (getDirectionsUrl / getPermanentMapUrl)
     *   https://maps.google.com/maps/...
     * The host is compared exactly, never by substring, so `evil-google.com` and
     * `google.com.evil.tld` fail. Nothing else is externalised: Razorpay, bank
     * and OTP pages keep loading inside the popup so `window.opener` can still
     * report the payment result.
     */
    static boolean isGoogleMapsTarget(String scheme, String host, String path) {
        if (!"https".equals(scheme)) return false;
        if (host == null) return false;
        String normalised = host.toLowerCase(java.util.Locale.ROOT);
        if (
            !"google.com".equals(normalised) &&
            !"www.google.com".equals(normalised) &&
            !"maps.google.com".equals(normalised)
        ) {
            return false;
        }
        if (path == null) return false;
        // /maps and /maps/... only — never a lookalike such as /mapsfoo.
        return path.equals("/maps") || path.startsWith("/maps/");
    }

    private static boolean isGoogleMapsUrl(Uri url) {
        if (url == null) return false;
        return isGoogleMapsTarget(url.getScheme(), url.getHost(), url.getPath());
    }

    /**
     * Schemes the popup handles itself and must never hand to the OS.
     *
     * A popup starts life at `about:blank` and Razorpay's receipt window writes
     * its document through `javascript:`/`data:`/`blob:`. Sending those to an
     * ACTION_VIEW intent would either throw or leave the popup blank.
     * Android's own comment in Bridge.launchIntent treats `data` and `blob`
     * the same way.
     */
    static boolean isInternalScheme(String scheme) {
        if (scheme == null) return true;
        switch (scheme) {
            case "about":
            case "data":
            case "blob":
            case "javascript":
                return true;
            // file:/content: are deliberately NOT internal: a popup
            // navigation to a local file or provider URI must not be
            // loaded in-popup (it would share the WebView -- and, on
            // about:blank boot, the print bridge -- with arbitrary local
            // content). They fall through to openExternally like any
            // other non-internal scheme.
            default:
                return false;
        }
    }

    /**
     * Whether a navigation to `scheme` must lose the `BurgonomicsPrint` bridge.
     *
     * The bridge exists only for the locally-written receipt document (the
     * popup opens on `about:blank` and the receipt HTML is written into it).
     * Any network navigation hands the popup to a remote document — Razorpay,
     * a bank, an OTP page — which must never see a JavascriptInterface, so the
     * bridge is detached in `onPageStarted` before that page's scripts run.
     * Unit testable without an Android runtime; pinned by
     * MainActivityPopupHardeningTest and the vitest source guard.
     */
    static boolean shouldDetachPrintBridge(String scheme) {
        // file:/content: detach too (and stickily -- see onPageStarted):
        // local-file documents are not the Razorpay receipt document this
        // bridge exists for, and must never receive it.
        return "http".equals(scheme) || "https".equals(scheme)
            || "file".equals(scheme) || "content".equals(scheme);
    }

    /**
     * Whether the document loading at `scheme` may receive the
     * `BurgonomicsPrint` bridge.
     *
     * Only local documents qualify: the receipt popup opens on `about:blank`
     * (`window.open("")` plus a `document.write`, auto-printing 400 ms later),
     * and Razorpay's receipt window writes through `data:`/`blob:`. Payment
     * popups open straight onto a network URL, so they never match and are
     * never given the bridge — not even for the brief `about:blank` instant
     * before their first navigation, because nothing is attached at creation.
     * Unit testable without an Android runtime; pinned by
     * MainActivityPopupHardeningTest and the vitest source guard.
     */
    static boolean shouldAttachPrintBridge(String scheme) {
        if (scheme == null || scheme.isEmpty()) return true;
        switch (scheme) {
            case "about":
            case "data":
            case "blob":
                return true;
            default:
                return false;
        }
    }

    /**
     * Whether this popup may expose the print bridge for a local document.
     * Only popups opened by the app's own bridge WebView qualify; a nested
     * window opened by network checkout content never does.
     */
    static boolean mayAttachPrintBridge(boolean allowPrintBridge, String scheme) {
        return allowPrintBridge && shouldAttachPrintBridge(scheme);
    }

    /** Opens a URL outside this app. Returns false when nothing can handle it. */
    private boolean openExternally(Uri url) {
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, url));
            return true;
        } catch (ActivityNotFoundException e) {
            return false;
        }
    }

    /**
     * Bridge exposed to the receipt popup as `window.BurgonomicsPrint`.
     *
     * `window.print()` does nothing in an Android WebView, so the receipt screen
     * could not be printed or saved as a PDF at all. Android's PrintManager
     * renders the SAME WebView through a PrintDocumentAdapter, which is what
     * produces the "Save as PDF" / printer picker sheet the customer expects.
     * The page is printed as laid out (no re-layout performed here) and the job
     * is posted to the UI thread because it is invoked from the JS bridge thread.
     */
    public static class ReceiptPrinter {
        private final WebView webView;

        ReceiptPrinter(WebView webView) {
            this.webView = webView;
        }

        /** Print job name shown in the Android print sheet and in "Save as PDF". */
        static String jobName(String title) {
            String trimmed = title == null ? "" : title.trim();
            return trimmed.isEmpty() ? "Burgonomics receipt" : trimmed;
        }

        @JavascriptInterface
        public void print() {
            if (webView == null) return;
            final Context context = webView.getContext();
            final String name = jobName(webView.getTitle());
            new Handler(Looper.getMainLooper()).post(
                () -> {
                    PrintManager manager =
                        (PrintManager) context.getSystemService(Context.PRINT_SERVICE);
                    if (manager == null) return;
                    manager.print(
                        name,
                        webView.createPrintDocumentAdapter(name),
                        new PrintAttributes.Builder()
                            .setMediaSize(PrintAttributes.MediaSize.ISO_A4)
                            .build()
                    );
                }
            );
        }
    }
}
