# Native release inputs

Set these GitHub Actions secrets separately in each repository (never commit values):

- MOBILE_PRODUCTION_ENV: JSON object of public VITE_* string values; VITE_APP_ENV=production, all six Firebase web configuration values, and the real HTTPS API base. Customer uses VITE_API_BASE_URL and VITE_PAYMENTS_API_BASE_URL plus VITE_RAZORPAY_KEY_ID=rzp_live_...; partner uses VITE_API_BASE. Include intended push flags. Values are bundled publicly, not server credentials.
- GOOGLE_SERVICES_JSON_BASE64: matching Android Firebase config, base64 encoded.
- GOOGLE_SERVICE_INFO_PLIST_BASE64: matching registered Apple Firebase config, base64 encoded.
- RELEASE_KEYSTORE_BASE64, RELEASE_STORE_PASSWORD, RELEASE_KEY_PASSWORD, RELEASE_KEY_ALIAS: Android upload signing inputs.
- RELEASE_CERT_SHA256: 64-hex SHA-256 of the Android upload certificate (compact or colon-separated). The Android release lane refuses to build without it, `scripts/verify-release-cert.sh` refuses to upload an APK/AAB whose signer does not match it, and the committed `com.burgonomics` assetlinks fingerprint must include it unless a separate Play app-signing pin applies (see below).
- PLAY_APP_SIGNING_CERT_SHA256: OPTIONAL. The SHA-256 Play uses to sign the INSTALLED app when Play App Signing is enabled (Play Console > App integrity > App signing key certificate). When set it takes precedence for the App Links check and `public/.well-known/assetlinks.json` must include it.
- PLAY_APP_SIGNING_NOT_ENROLLED: repository variable (not a secret), exact string `true` only. Required by the release lane when `PLAY_APP_SIGNING_CERT_SHA256` is unset: it is the owner/operator's explicit Play Console confirmation that the app is NOT enrolled in Play App Signing, so the upload certificate is the installed-app certificate. Neither flag set fails closed.
- MOBILE_STAGING_ENV, STAGING_GOOGLE_SERVICE_INFO_PLIST_BASE64: OPTIONAL demo lane only (ios-build.yml / ios-unsigned-ipa.yml with `real_staging` selected). MOBILE_STAGING_ENV is a JSON object of public VITE_* staging values (no live payments) and the plist secret is the matching staging Apple Firebase config, base64 encoded. The default simulator fixture needs neither; a `real_staging` run fails with the missing key name.

Preparation fails with the missing key name, never its value. Ignored generated files are .env.production, android/app/google-services.json and ios/App/App/GoogleService-Info.plist. Apple registrations/APNs keys must be configured by the account owner.

## Android App Links certificate (Play App Signing)

Android verifies a Digital Asset Links claim against the certificate of the INSTALLED app, not the certificate CI signs the uploaded artifact with.

- Play App Signing NOT enrolled: the upload certificate is the app certificate. RELEASE_CERT_SHA256 is the pin and assetlinks.json must publish it. The release lane requires the repository variable `PLAY_APP_SIGNING_NOT_ENROLLED=true` in that case; if neither the Play pin nor that confirmation is configured it fails closed rather than guessing.
- Play App Signing ENROLLED: Google re-signs the installed app with the Play app-signing key. assetlinks.json must publish THAT certificate's SHA-256 (Play Console > App integrity > App signing key certificate), supplied as PLAY_APP_SIGNING_CERT_SHA256. RELEASE_CERT_SHA256 remains required: it verifies the APK/AAB this lane produces.

The owner must confirm the enrollment status in Play Console before the first store upload and supply the app-signing fingerprint if enrolled (or set `PLAY_APP_SIGNING_NOT_ENROLLED=true` in the customer repo and root repo if not enrolled); this repository cannot know it and never fabricates one. `node scripts/generate-assetlinks.mjs --check --require-release-cert` compares the Play pin first when set and otherwise requires `PLAY_APP_SIGNING_NOT_ENROLLED=true` before comparing the upload pin against the published fingerprint; it fails closed on a missing (release lane), malformed or mismatched pin. Regenerate only after a deliberate rotation, as described under Store association check below.

## Android WebView origin (production release lanes only)

Firebase Phone Auth/reCAPTCHA accepts only the project's authorized domains, and the Capacitor Android WebView otherwise serves the bundled app from `https://localhost`, which is not authorized. `scripts/apply-android-origin.mjs` rewrites the generated `android/app/src/main/assets/capacitor.config.json` after `npx cap sync android` to `server.hostname: "burgonomics.web.app"` plus `server.androidScheme: "https"`, so the WebView origin is the production hosting domain while the assets stay bundled and served locally. It fails closed when that file is missing (run cap sync first), is malformed, or already declares `server.url` (remote-URL mode is never silently rewritten), and it accepts no host other than `burgonomics.web.app`.

Only the production Android release lanes run it: `android-build.yml` and the customer leg of the root `android-release-aab.yml` (the partner leg must not). `npm run cap:sync:android:prod` is the same patch on top of `cap:sync:android`. The staging `cap:sync:android` script and `ci.yml`'s staging compile lane are unchanged; iOS and staging keep the default origin.

The origin change also changes the WebView's storage scope once for an upgraded install (localStorage/IndexedDB/cookies are per origin), so a physical-device check of sign-in and of any locally persisted checkout/reconciliation state is required before release.

## Apple distribution secrets

ASC_API_KEY_BASE64 (base64 .p8), ASC_KEY_ID, ASC_ISSUER_ID, APPLE_TEAM_ID, IOS_CERTIFICATE_BASE64 (base64 distribution .p12), IOS_CERTIFICATE_PASSWORD, IOS_PROFILE_BASE64 (base64 App Store profile with exact bundle and production push). All present enables the signed archive and IPA export in ios-distribution.yml; that lane fails closed on any missing signing material and has no unsigned archive path. Separately ticking the upload_to_testflight dispatch input additionally uploads that same IPA to App Store Connect (TestFlight) with the same key; it is never automatic and never submits for review. Run directly, scripts/archive_ios.py with no secrets and no IOS_DISTRIBUTION_OPT_IN produces an unsigned archive instead (not an IPA); partial configuration fails closed: signing material without IOS_DISTRIBUTION_OPT_IN is refused rather than falling back, and once opted in, missing secrets are named. Temporary keychain/private files/profile are cleaned in finally.

## Apple web association

Set build environment TEAM_ID to the real Apple application-identifier prefix. Native CI maps APPLE_TEAM_ID secret to TEAM_ID. Every npm production/mobile build generates AASA; unset omits it, invalid fails and removes stale output. Host generated JSON without redirects; merge both app entries when sharing a host. No placeholder document is committed.

## Store association check (Android + iOS)

The Apple association file is generated from `TEAM_ID` at build time (unset omits it, invalid fails and removes stale output). `public/.well-known/assetlinks.json` (Android) is a committed document VERIFIED against the pinned release-certificate fingerprints by `node scripts/generate-assetlinks.mjs` (its default mode is a check; it fails closed on a missing file, a malformed fingerprint or any drift). After a deliberate keystore rotation, regenerate it with `ANDROID_ASSETLINKS_PINS='{"com.burgonomics":["AA:.."],"com.burgonomics.partner":["BB:.."]}' node scripts/generate-assetlinks.mjs --write` and commit the result; that script never fabricates a placeholder. Before store submission, verify per host: fetch `https://<each-applinks-host>/.well-known/assetlinks.json` and `/apple-app-site-association` (no redirects, correct content-type) and confirm the fingerprint/team and package/bundle ids match the release build. A mismatch fails open to the browser — same as today — it never grants the app a URL it should not handle.

## Release build numbers

`scripts/bump-release-version.mjs` computes `committed + 1 + offset` (or an explicit strictly-greater dispatch input) and rewrites the version file for the build only. The bumped value is NOT persisted back to the repository, and the release workflows are serialised with `concurrency` groups so two dispatches cannot sign at the same time. Two dispatches of the same release workflow from the SAME commit therefore mint the SAME build number; the store upload will reject the duplicate, which is the intended fail-closed outcome. For a second release from an unchanged commit, pass `version_offset` (1, 2, ...) or an explicit `version_code` greater than the committed value.

Simulator jobs use an explicit macOS-only non-live fixture and --mode staging to compile without account credentials. These jobs never archive/export a store artifact. Production Android and Apple archive jobs still require all production configuration secrets and fail clearly if absent. Do not submit simulator artifacts.
