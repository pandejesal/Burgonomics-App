/**
 * Privacy-choice copy must match what the app actually does.
 *
 * Pre-fix the Settings screen said the analytics / personalisation choices were
 * "Saved on this device only" and that "no analytics data is currently
 * collected or shared" — while `consentService.recordConsent` POSTs the purpose,
 * the choice and the notice version to `/consent/record`, which stores
 * `users/{uid}/consent_events` as consent evidence. The Privacy Policy did not
 * mention that record at all.
 *
 * These assertions pin the honest wording and the policy sentence, so neither
 * the screen nor the policy can drift back to "device only".
 */
import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { CONSENT_NOTICE_VERSION } from "../src/features/settings/services/consentService";

const read = (relativePath: string) => readFileSync(resolve(__dirname, relativePath), "utf8");

describe("privacy-choice copy is honest about the server-side consent record", () => {
  const settings = read("../src/routes/profile.settings.tsx");
  const consentService = read("../src/features/settings/services/consentService.ts");
  const legalContent = read("../src/features/legal/content/legalContent.ts");
  const privacyHtml = read("../public/legal/privacy/index.html");

  it("the settings screen no longer claims the choice is device-only", () => {
    expect(settings).not.toContain("Saved on this device only");
    expect(settings).toContain("recorded on your account as consent evidence");
    // The screen points the customer at the policy for the detail.
    expect(settings).toContain('to="/privacy"');
  });

  it("the service really does record the choice on the account", () => {
    // The copy above is only honest because this call exists.
    expect(consentService).toContain("/consent/record");
    expect(consentService).toContain("consent_events");
  });

  it("the privacy policy discloses the consent record", () => {
    expect(legalContent).toContain("record the purpose, the choice, the notice version");
    expect(privacyHtml).toContain("as evidence that the consent was given or withdrawn");
  });

  // W9-R1-F1: the client now names the notice version it sends, so a decision
  // queued offline and replayed later is stamped with the notice the customer
  // actually saw. The server validates against an append-only allowlist; if the
  // two files drift the queue would start failing with INVALID_NOTICE_VERSION.
  it("the client's notice version is one the server accepts", () => {
    const serverPath = resolve(__dirname, "../../functions/src/modules/consent/consent.ts");
    // A standalone clone of this repo has no sibling functions/ checkout; the
    // copy assertions above still run.
    if (!existsSync(serverPath)) return;
    const server = readFileSync(serverPath, "utf8");
    const serverVersion = server.match(/CONSENT_NOTICE_VERSION\s*=\s*"([^"]+)"/)?.[1];
    expect(serverVersion, "server CONSENT_NOTICE_VERSION").toBeTruthy();
    expect(serverVersion).toBe(CONSENT_NOTICE_VERSION);
  });

  // W9-R1-F1: the settings copy may only claim an account record because a
  // device-only outcome is now queued and replayed (see consentPending).
  it("the device-only path really queues and retries for every purpose", () => {
    const pending = read("../src/features/settings/services/consentPending.ts");
    expect(pending).toContain("queuePendingConsent");
    expect(pending).toContain("flushPendingConsentSync");
    expect(pending).toContain("onAuthUidChange");
    expect(pending).toContain("noticeVersion");
    const settingsRepository = read("../src/features/settings/repositories/SettingsRepository.ts");
    expect(settingsRepository).toContain("recordConsentDurably");
  });
});
