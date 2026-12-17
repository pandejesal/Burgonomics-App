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
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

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
});
