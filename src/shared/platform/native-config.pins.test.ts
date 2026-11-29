import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Native-config pins from the 2026-11-29 verification (areas A and B).
 *
 * A10 (Medium): file_paths.xml granted the WHOLE external-storage root
 * (`<external-path path=".">`) through the FileProvider, and no shipped code
 * uses it. Only the app cache is shared now.
 *
 * A9 (Low): the JS creates the `burgonomics_updates_channel` channel, but the
 * manifest had no `default_notification_channel_id`, so a message without an
 * explicit channel landed on the system fallback.
 *
 * B7 (High): generate-aasa.mjs keys the Apple association file off TEAM_ID, and
 * neither iOS workflow passed it, so a release build shipped entitlements that
 * claim applinks with no AASA behind them.
 */
const root = process.cwd();
const read = (rel: string) => readFileSync(resolve(root, rel), "utf8");

describe("customer native config pins", () => {
  it("does not expose the external-storage root through the FileProvider", () => {
    const xml = read("android/app/src/main/res/xml/file_paths.xml");
    expect(xml).not.toMatch(/<external-path\b/);
    expect(xml).toContain('<cache-path name="my_cache_images" path="." />');
  });

  it("names the notification channel the JS creates", () => {
    const manifest = read("android/app/src/main/AndroidManifest.xml");
    expect(manifest).toContain("com.google.firebase.messaging.default_notification_channel_id");
    expect(manifest).toContain('android:value="burgonomics_updates_channel"');
    // The channel id in the manifest must be the one the app actually creates.
    expect(read("src/shared/platform/pushNotifications.ts")).toContain(
      'id: "burgonomics_updates_channel"',
    );
  });

  it("declares only the location usage string the app actually requests", () => {
    const plist = read("ios/App/App/Info.plist");
    expect(plist).toContain("NSLocationWhenInUseUsageDescription");
    expect(plist).not.toContain("NSLocationAlwaysAndWhenInUseUsageDescription");
  });

  it("gives both iOS workflows the TEAM_ID that generate-aasa.mjs reads", () => {
    for (const wf of [
      ".github/workflows/ios-build.yml",
      ".github/workflows/ios-distribution.yml",
    ]) {
      const yml = read(wf);
      expect(yml, `${wf} must pass TEAM_ID to the AASA generator`).toMatch(
        /TEAM_ID:\s*\$\{\{\s*secrets\.APPLE_TEAM_ID\s*\}\}/,
      );
    }
    // The generator's contract: TEAM_ID is the only input it reads.
    expect(read("scripts/generate-aasa.mjs")).toContain("process.env.TEAM_ID");
  });
});
