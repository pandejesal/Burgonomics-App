package com.burgonomics;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

/**
 * Guards the Razorpay popup's cleartext and JS-bridge policy.
 *
 * The popup exists so Razorpay/bank/OTP pages keep `window.opener` and can
 * report the payment result, and so the locally-written receipt document can
 * print through `window.BurgonomicsPrint`. Two rules keep that from becoming
 * a bridge into a remote page:
 *
 *  1. `http:` is never loaded in-popup. Bank and OTP pages are HTTPS, and an
 *     http: document is network-modifiable, so it is handed to the OS browser
 *     instead (the navigation policy in `shouldOverrideUrlLoading`).
 *  2. The print bridge belongs to the local receipt document only. The first
 *     network navigation strips it in `onPageStarted`, before that page's
 *     scripts run (`shouldDetachPrintBridge`).
 *
 * The bridge itself exposes exactly one method, `print()`: it hands the
 * WebView to Android's PrintManager and reads nothing back (no cookies, no
 * DOM, no storage).
 */
public class MainActivityPopupHardeningTest {

    @Test
    public void networkNavigationsLoseThePrintBridge() {
        assertTrue(MainActivity.shouldDetachPrintBridge("http"));
        assertTrue(MainActivity.shouldDetachPrintBridge("https"));
        // Local-file/provider documents are not the receipt document either;
        // detachment is additionally sticky in onPageStarted, so a later
        // about:/data: navigation can never re-attach the bridge.
        assertTrue(MainActivity.shouldDetachPrintBridge("file"));
        assertTrue(MainActivity.shouldDetachPrintBridge("content"));
    }

    @Test
    public void localPopupDocumentsKeepThePrintBridge() {
        // about:blank is how the popup boots and how the receipt HTML is
        // written; data:/blob: are the other local-document shapes.
        assertFalse(MainActivity.shouldDetachPrintBridge("about"));
        assertFalse(MainActivity.shouldDetachPrintBridge("data"));
        assertFalse(MainActivity.shouldDetachPrintBridge("blob"));
        assertFalse(MainActivity.shouldDetachPrintBridge("javascript"));
        // External-app schemes never carried the bridge either.
        assertFalse(MainActivity.shouldDetachPrintBridge("upi"));
        assertFalse(MainActivity.shouldDetachPrintBridge("intent"));
        assertFalse(MainActivity.shouldDetachPrintBridge(null));
    }

    @Test
    public void onlyLocalDocumentsQualifyForThePrintBridge() {
        // The receipt popup (window.open("") + document.write) and Razorpay's
        // receipt window shapes.
        assertTrue(MainActivity.shouldAttachPrintBridge(null));
        assertTrue(MainActivity.shouldAttachPrintBridge(""));
        assertTrue(MainActivity.shouldAttachPrintBridge("about"));
        assertTrue(MainActivity.shouldAttachPrintBridge("data"));
        assertTrue(MainActivity.shouldAttachPrintBridge("blob"));
    }

    @Test
    public void networkAndExternalDocumentsNeverQualifyForThePrintBridge() {
        // Payment popups open straight onto these, so they are never given
        // the bridge — not even briefly before their first navigation.
        assertFalse(MainActivity.shouldAttachPrintBridge("http"));
        assertFalse(MainActivity.shouldAttachPrintBridge("https"));
        assertFalse(MainActivity.shouldAttachPrintBridge("javascript"));
        assertFalse(MainActivity.shouldAttachPrintBridge("upi"));
        assertFalse(MainActivity.shouldAttachPrintBridge("intent"));
        assertFalse(MainActivity.shouldAttachPrintBridge("file"));
    }

    @Test
    public void onlyPopupsOpenedByTheAppBridgeMayExposeThePrintBridge() {
        // The receipt popup is opened by the app's bridge document and gets
        // the bridge for local documents only.
        assertTrue(MainActivity.mayAttachPrintBridge(true, "about"));
        assertTrue(MainActivity.mayAttachPrintBridge(true, "data"));
        assertTrue(MainActivity.mayAttachPrintBridge(true, "blob"));
        assertFalse(MainActivity.mayAttachPrintBridge(true, "https"));
        // A nested window opened by network checkout content (e.g. a bank page
        // calling window.open('about:blank')) must never receive the bridge.
        assertFalse(MainActivity.mayAttachPrintBridge(false, "about"));
        assertFalse(MainActivity.mayAttachPrintBridge(false, null));
        assertFalse(MainActivity.mayAttachPrintBridge(false, "data"));
        assertFalse(MainActivity.mayAttachPrintBridge(false, "https"));
    }

    @Test
    public void receiptJobNameFallsBackWhenBlank() {
        assertEquals("Burgonomics receipt", MainActivity.ReceiptPrinter.jobName(null));
        assertEquals("Burgonomics receipt", MainActivity.ReceiptPrinter.jobName(""));
        assertEquals("Burgonomics receipt", MainActivity.ReceiptPrinter.jobName("   "));
        assertEquals("Order BG-1", MainActivity.ReceiptPrinter.jobName("  Order BG-1  "));
    }
}
