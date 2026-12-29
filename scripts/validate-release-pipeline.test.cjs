"use strict";
// Static pins for the customer release pipeline's native config (2026-12-16):
// mac-build ordering, WKAppBoundDomains/host alignment, data-extraction
// exclusion, App Link path segmentation, capacitor.config drift, and the
// popup print-bridge hardening. Pure file reads -- no build, no Gradle.
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

test("mac-build.sh: configure-ios-firebase runs after cap sync ios and before patch-ios-spm", () => {
  const script = read("mac-build.sh");
  const sync = script.indexOf("npx cap sync ios");
  const configure = script.indexOf("node scripts/configure-ios-firebase.mjs");
  const patch = script.indexOf("node scripts/patch-ios-spm.js");
  assert.ok(sync !== -1 && configure > sync, "configure must follow cap sync ios");
  assert.ok(patch !== -1 && patch > configure, "patch-ios-spm must follow configure-ios-firebase");
});

// ---------------------------------------------------------------------------
// Dependency installation: lifecycle scripts are disabled everywhere.
//
// DEPENDENCIES policy (partner parity, W3-R4-F2): a package preinstall/install/
// postinstall hook is unreviewed third-party code that runs with whatever the
// job has in its environment. Customer lanes install with `npm ci`, which
// executes those hooks by default, so every install in .github/workflows/*.yml
// and mac-build.sh must pass --ignore-scripts. The iOS/Android release lanes
// already did; the generic CI jobs and the Mac archive script did not, which is
// exactly the gap a reviewer cannot see by reading one workflow at a time.
// ---------------------------------------------------------------------------

/**
 * Executable lines of a shell-ish file: comment-only lines are dropped. Each
 * entry keeps its original 1-based line number, so a reported location points
 * at the real file line instead of the index left after filtering comments.
 * @returns {{ line: string, number: number }[]}
 */
function executableLines(text) {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line, index) => ({ line, number: index + 1 }))
    .filter(({ line }) => !line.trim().startsWith("#"));
}

test("executableLines reports the real 1-based line number after dropping comments", () => {
  const fixture = [
    "# leading comment",
    "",
    "  # indented comment",
    "npm ci --ignore-scripts",
    "echo keep",
    "npm install",
  ].join("\n");
  assert.deepStrictEqual(
    executableLines(fixture).map(({ line, number }) => [number, line]),
    [
      [2, ""],
      [4, "npm ci --ignore-scripts"],
      [5, "echo keep"],
      [6, "npm install"],
    ],
    "the offender on file line 4 must not be reported as filtered index 2",
  );
});

/**
 * Problems with the install lines of a Mac archive script (empty means clean).
 * Both flags are required on every branch: --ignore-scripts keeps package
 * lifecycle hooks off a signing machine, --legacy-peer-deps keeps the install
 * on the peer graph the committed lock was built with.
 */
function macBuildInstallProblems(text) {
  const installs = executableLines(text)
    .map(({ line }) => line)
    .filter((line) => /^\s*npm\s+(ci|install)\b/.test(line));
  const problems = [];
  if (installs.length < 2) problems.push(`mac-build.sh installs not found (${installs.length})`);
  for (const line of installs) {
    for (const flag of ["--ignore-scripts", "--legacy-peer-deps"]) {
      if (!line.includes(flag)) problems.push(`mac-build.sh must pass ${flag}: ${line.trim()}`);
    }
  }
  return { installs, problems };
}

test("every `npm ci` in .github/workflows and mac-build.sh disables lifecycle scripts", () => {
  const workflows = fs
    .readdirSync(path.join(ROOT, ".github/workflows"))
    .filter((name) => /\.ya?ml$/.test(name));
  assert.ok(workflows.length >= 5, `only ${workflows.length} workflows found — scan is vacuous`);

  const offenders = [];
  const locations = [];
  for (const name of workflows) {
    const rel = `.github/workflows/${name}`;
    for (const { line, number } of executableLines(read(rel))) {
      if (!/(?:^|[\s;&|(])npm\s+ci\b/.test(line)) continue;
      locations.push(`${rel}:${number}`);
      if (!line.includes("--ignore-scripts")) offenders.push(`${rel}:${number}: ${line.trim()}`);
    }
    // `npm install` performs the same lifecycle hooks, so it is only acceptable
    // when it disables them (the lane's ephemeral --prefix toolchain install).
    for (const { line, number } of executableLines(read(rel))) {
      if (!/(?:^|[\s;&|(])npm\s+install\b/.test(line)) continue;
      if (line.includes("--ignore-scripts")) continue;
      offenders.push(`${rel}:${number}: ${line.trim()} (add --ignore-scripts)`);
    }
  }
  assert.ok(
    locations.length >= 6,
    `expected at least 6 npm ci installs across the lanes, saw ${locations.length}`,
  );
  assert.deepStrictEqual(
    offenders,
    [],
    "lifecycle scripts must be disabled:\n" + offenders.join("\n"),
  );

  // W9-R2-F3: docs/customer-dependency-policy.md states that a lock built with
  // --legacy-peer-deps must be installed with the same flag, explicitly. The
  // generic ci.yml jobs and the emulator lane relied on .npmrc alone while the
  // iOS/Android release lanes passed it, so the same commit could shape a
  // different peer graph depending on which job installed it. Every `npm ci` in
  // .github/workflows now names both flags; this is the guard that keeps it so.
  const missingPeerFlag = [];
  for (const name of workflows) {
    const rel = `.github/workflows/${name}`;
    for (const { line, number } of executableLines(read(rel))) {
      if (!/(?:^|[\s;&|(])npm\s+ci\b/.test(line)) continue;
      if (line.includes("--legacy-peer-deps")) continue;
      missingPeerFlag.push(`${rel}:${number}: ${line.trim()}`);
    }
  }
  assert.deepStrictEqual(
    missingPeerFlag,
    [],
    "every `npm ci` must pass --legacy-peer-deps explicitly (the lock was built with it; " +
      ".npmrc alone is not the contract):\n" +
      missingPeerFlag.join("\n"),
  );

  // mac-build.sh is the Mac archive/notarize path: the one place a postinstall
  // hook would run on a signing machine with the release keychain unlocked.
  // Both flags are load-bearing there: .npmrc alone is not the contract (a
  // runner/machine may ignore it), and the lock was built with
  // --legacy-peer-deps.
  const macBuild = read("mac-build.sh");
  const { installs, problems: macBuildProblems } = macBuildInstallProblems(macBuild);
  assert.ok(installs.length >= 2, `mac-build.sh installs not found (${installs.length})`);
  assert.deepStrictEqual(macBuildProblems, [], macBuildProblems.join("\n"));
  for (const branch of ["npm ci", "npm install"]) {
    assert.match(
      macBuild,
      new RegExp(`${branch} --ignore-scripts --legacy-peer-deps`),
      `mac-build.sh must pass both flags on the \`${branch}\` branch`,
    );
  }
  // Negative control: dropping either flag from the real script must be
  // reported, so the guard cannot rot into "permits everything".
  for (const flag of ["--ignore-scripts", "--legacy-peer-deps"]) {
    const dropped = macBuild.replaceAll(flag, "");
    assert.notStrictEqual(dropped, macBuild, `fixture must drop ${flag}`);
    assert.ok(
      macBuildInstallProblems(dropped).problems.some((problem) => problem.includes(flag)),
      `dropping ${flag} from mac-build.sh must fail this guard`,
    );
  }
});

test(".gitleaks.toml extends the default rule set and exempts nothing by path", () => {
  const config = read(".gitleaks.toml");
  const extendBlock = config.match(/\[extend\]([\s\S]*?)(?:\n\[|$)/);
  assert.ok(extendBlock, "gitleaks config must contain an [extend] block");
  assert.match(
    extendBlock[1],
    /^\s*useDefault\s*=\s*true\s*$/m,
    "useDefault = true is required: without it the scan only uses this file's own rules",
  );
  // W7-R2-F4: the lone allowlist pointed at src/features/loyalty/state/
  // loyaltyStore.ts, which the loyalty retirement deleted. A path allowlist for
  // a path that does not exist exempts nothing and would silently cover a
  // future file at the same path, so the config now declares none. Any allowlist
  // that comes back must name a file that exists and stay scoped to it.
  const allowlistBlocks = [...config.matchAll(/^\[\[?allowlists?\]\]?/gm)];
  const allowlistPaths = [...config.matchAll(/paths\s*=\s*\[([^\]]*)\]/g)]
    .flatMap((match) => [...match[1].matchAll(/'([^']+)'|"([^"]+)"/g)])
    .map((match) => match[1] ?? match[2]);
  for (const allowlistPath of allowlistPaths) {
    const literal = allowlistPath.replace(/\\/g, "").replace(/\.\*/g, "");
    assert.ok(
      literal.trim().length > 0 && fs.existsSync(path.join(ROOT, literal)),
      `allowlist path ${allowlistPath} no longer exists — delete the dead allowlist ` +
        "instead of keeping a policy entry that exempts nothing",
    );
  }
  if (allowlistPaths.length === 0) {
    assert.deepStrictEqual(
      allowlistBlocks,
      [],
      "an allowlist block with no path-scoped entry is a wildcard exemption; drop it",
    );
  }

  // Git-history false positives stay pinned per finding, not per path.
  const ignore = read(".gitleaksignore");
  const fingerprints = ignore
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
  assert.ok(fingerprints.length >= 1, "the reviewed-history fingerprints must stay pinned");
  for (const fingerprint of fingerprints)
    assert.match(
      fingerprint,
      /^[0-9a-f]{40}:[^:\n]+:[a-z0-9-]+:\d+$/,
      `gitleaks ignore entry ${fingerprint} must be commit:file:rule:line`,
    );
});

/** The `<string>` values of one `<key>…</key><array>` block of Info.plist. */
const plistArray = (plist, key) => {
  const keyIndex = plist.indexOf(`<key>${key}</key>`);
  assert.ok(keyIndex !== -1, `${key} missing from Info.plist`);
  const start = plist.indexOf("<array>", keyIndex);
  const end = plist.indexOf("</array>", start);
  assert.ok(start !== -1 && end > start, `${key} has no <array> block`);
  return [...plist.slice(start, end).matchAll(/<string>([^<]+)<\/string>/g)].map((m) => m[1]);
};

/**
 * The exact WKAppBoundDomains set. App-Bound Domains is checked only for the
 * top-level frame and WebKit caps the list at 10 domains, so this is the
 * navigation/payment/Auth set -- deliberately not every host the app fetches.
 */
const WK_APP_BOUND_DOMAINS = [
  // Capacitor requires the shell's OWN origin (capacitor://localhost) in this
  // list whenever limitsNavigationsToAppBoundDomains is true; without it the
  // WebView origin is not app-bound and bridge injection can fail at runtime.
  "localhost",
  "burgonomics.web.app",
  "checkout.razorpay.com",
  "api.razorpay.com",
  "apis.google.com",
  "www.google.com",
  "www.gstatic.com",
  "burgonomics-7faa8.firebaseapp.com",
  "burgonomics-prod.firebaseapp.com",
];

/**
 * Hosts loaded only as ordinary subresources (fetch/XHR). WebKit does not
 * apply App-Bound Domains to them; the CSP and ATS do. They must stay out of
 * the 10-domain budget and be named as such in the plist comment.
 */
const SUBRESOURCE_ONLY_HOSTS = [
  "cloudfunctions.net",
  "googleapis.com",
  "nominatim.openstreetmap.org",
];

test("customer WKAppBoundDomains align with customer hosts (no partner host)", () => {
  const plist = read("ios/App/App/Info.plist");
  const domains = plistArray(plist, "WKAppBoundDomains");
  assert.deepStrictEqual(
    domains,
    WK_APP_BOUND_DOMAINS,
    "the App-Bound Domains list changed; update the pinned navigation set deliberately",
  );
  assert.ok(domains.length <= 10, "WebKit caps WKAppBoundDomains at 10 domains");

  // The comment and the list must tell the same story: WebKit checks
  // App-Bound Domains for the top-level frame only, so the comment may not
  // claim to inventory every loaded host, and the fetch-only hosts stay out.
  const commentStart = plist.indexOf("<!--", plist.indexOf("WKAppBoundDomains"));
  const comment = plist.slice(commentStart, plist.indexOf("-->", commentStart));
  assert.match(comment, /top-level/i, "the comment must state the top-level-frame scope");
  assert.match(comment, /CSP/, "the comment must name the CSP that governs subresources");
  assert.match(comment, /App Transport Security|ATS/, "the comment must name ATS");
  assert.ok(
    !/every host/i.test(comment),
    "the list is not a complete host inventory; the comment must not claim it is",
  );
  for (const host of SUBRESOURCE_ONLY_HOSTS) {
    assert.ok(
      !domains.some((domain) => domain.includes(host)),
      `${host} is a subresource host; it must not spend one of the 10 domain slots`,
    );
    assert.ok(
      comment.includes(host),
      `the comment must name ${host} as CSP/ATS-governed so its absence is not read as an omission`,
    );
  }

  // The navigation allowlist must not keep claiming the hosts that serve no
  // association file of ours (W5-R2-F2): burgonomics.com is not attached and
  // rewrites every path to the SPA shell, burgonomics.netlify.app publishes a
  // different package's assetlinks.json.
  for (const host of [
    "burgonomics.com",
    "www.burgonomics.com",
    "burgonomics.netlify.app",
    "partner.burgonomics.com",
  ]) {
    assert.ok(
      !domains.includes(host),
      `${host} must not be in the customer shell's WKAppBoundDomains`,
    );
  }
  assert.ok(!/<string>fetch<\/string>/.test(plist), "customer must not declare background fetch");
});

test("associated domains name exactly the hosts that serve an AASA (Android parity)", () => {
  const entitlements = read("ios/App/App/App.entitlements");
  const start = entitlements.indexOf("<key>com.apple.developer.associated-domains</key>");
  const array = entitlements.slice(start, entitlements.indexOf("</array>", start));
  const applinks = [...array.matchAll(/<string>applinks:([^<]+)<\/string>/g)]
    .map((m) => m[1])
    .sort();
  const manifest = read("android/app/src/main/AndroidManifest.xml");
  const androidHosts = [
    ...new Set(
      [...manifest.matchAll(/android:scheme="https" android:host="([^"]+)"/g)].map((m) => m[1]),
    ),
  ].sort();
  assert.deepStrictEqual(applinks, androidHosts, "iOS and Android must claim the same link hosts");
  // W5-R2-F2: the declared set is the host that actually serves OUR association
  // files. Verified live 2026-12-18: burgonomics.web.app answers
  // /.well-known/assetlinks.json with the pinned com.burgonomics fingerprint,
  // while burgonomics.com serves the SPA shell and burgonomics.netlify.app
  // serves another package's file. Listing an unverified host is how universal
  // links silently verify against nothing.
  assert.deepStrictEqual(
    applinks,
    ["burgonomics.web.app"],
    "the declared App/Universal Link host set must be the verified association host",
  );
  // Observed live 2026-12-20: burgonomics.firebaseapp.com serves the SAME
  // production build as burgonomics.web.app, while the staging deploy is
  // burgonomics-7faa8.web.app. The project domain is still not an associated
  // domain: the App/Universal Link host set is pinned to the one host the AASA
  // is generated for (burgonomics.web.app), and Firebase auth domains belong
  // in WKAppBoundDomains for the webview (ios/App/App/Info.plist) instead.
  assert.ok(
    !array.includes("firebaseapp.com"),
    "a Firebase project domain must not be an associated domain (App Link hosts are pinned to burgonomics.web.app; auth domains are WKAppBoundDomains)",
  );
});

test("AndroidManifest excludes backup/transfer and segments App Link paths to the customer AASA set", () => {
  const manifest = read("android/app/src/main/AndroidManifest.xml");
  assert.ok(manifest.includes('android:dataExtractionRules="@xml/data_extraction_rules"'));
  const rules = read("android/app/src/main/res/xml/data_extraction_rules.xml");
  assert.ok(rules.includes("<cloud-backup>") && rules.includes("<device-transfer>"));
  const prefixes = [
    ...new Set([...manifest.matchAll(/android:pathPrefix="([^"]+)"/g)].map((m) => m[1])),
  ].sort();
  assert.deepEqual(prefixes, ["/menu/", "/orders/", "/profile/", "/support"]);
});

test("generated capacitor.config.json files (when generated) do not drift from capacitor.config.ts", () => {
  const ts = read("capacitor.config.ts");
  const appId = /appId:\s*"([^"]+)"/.exec(ts)[1];
  const webDir = /webDir:\s*"([^"]+)"/.exec(ts)[1];
  const section = (start, end) => {
    const from = ts.indexOf(start);
    const to = ts.indexOf(end, from + start.length);
    assert.ok(
      from !== -1 && to > from,
      `capacitor.config.ts section ${start.trim()} missing/out of order`,
    );
    return ts.slice(from, to);
  };
  const sections = {
    ios: section("  ios: {", "  android: {"),
    android: section("  android: {", "  plugins: {"),
    splash: section("    SplashScreen: {", "    // Core SystemBars"),
    systemBars: section("    SystemBars: {", "    StatusBar: {"),
    statusBar: section("    StatusBar: {", "    Keyboard: {"),
  };
  const tsExpectations = [
    [sections.ios, /contentInset:\s*"always"/, "ios.contentInset always"],
    [sections.ios, /limitsNavigationsToAppBoundDomains:\s*true/, "iOS App Bound Domains"],
    [sections.ios, /webContentsDebuggingEnabled:\s*false/, "iOS Web Inspector disabled"],
    [sections.android, /allowMixedContent:\s*false/, "Android mixed content disabled"],
    [
      sections.android,
      /webContentsDebuggingEnabled:\s*false/,
      "Android WebView debugging disabled",
    ],
    [sections.splash, /backgroundColor:\s*"#0E4825"/, "SplashScreen backgroundColor #0E4825"],
    [sections.splash, /launchAutoHide:\s*false/, "launchAutoHide false"],
    [sections.splash, /splashFullScreen:\s*false/, "splashFullScreen false"],
    [sections.splash, /splashImmersive:\s*false/, "splashImmersive false"],
    [sections.systemBars, /style:\s*"DEFAULT"/, "SystemBars DEFAULT"],
    [sections.statusBar, /style:\s*"DEFAULT"/, "StatusBar DEFAULT"],
    [sections.statusBar, /backgroundColor:\s*"#FFFFFF"/, "StatusBar white background"],
  ];
  for (const [text, pattern, label] of tsExpectations) {
    assert.match(text, pattern, `capacitor.config.ts must keep ${label}`);
  }

  for (const relative of [
    "capacitor.config.json",
    "ios/App/App/capacitor.config.json",
    "android/app/src/main/assets/capacitor.config.json",
  ]) {
    const jsonPath = path.join(ROOT, relative);
    if (!fs.existsSync(jsonPath)) continue;
    const json = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
    assert.strictEqual(json.appId, appId, `${relative}: appId drifted from capacitor.config.ts`);
    assert.strictEqual(json.webDir, webDir, `${relative}: webDir drifted from capacitor.config.ts`);
    assert.ok(
      !Object.prototype.hasOwnProperty.call(json, "bundledWebRuntime"),
      `${relative}: removed schema key bundledWebRuntime must not be regenerated`,
    );
    assert.strictEqual(json.ios?.contentInset, "always", `${relative}: ios.contentInset drifted`);
    assert.strictEqual(
      json.ios?.limitsNavigationsToAppBoundDomains,
      true,
      `${relative}: limitsNavigationsToAppBoundDomains drifted`,
    );
    assert.strictEqual(
      json.ios?.webContentsDebuggingEnabled,
      false,
      `${relative}: iOS Web Inspector debugging must stay disabled`,
    );
    assert.strictEqual(
      json.android?.allowMixedContent,
      false,
      `${relative}: allowMixedContent drifted`,
    );
    assert.strictEqual(
      json.android?.webContentsDebuggingEnabled,
      false,
      `${relative}: Android WebView debugging must stay disabled`,
    );
    assert.strictEqual(
      json.plugins?.SplashScreen?.launchAutoHide,
      false,
      `${relative}: launchAutoHide drifted`,
    );
    assert.strictEqual(
      json.plugins?.SplashScreen?.backgroundColor,
      "#0E4825",
      `${relative}: SplashScreen.backgroundColor drifted`,
    );
    assert.strictEqual(
      json.plugins?.SplashScreen?.launchShowDuration,
      1200,
      `${relative}: launchShowDuration drifted`,
    );
    assert.strictEqual(
      json.plugins?.SplashScreen?.androidSplashResourceName,
      "splash",
      `${relative}: androidSplashResourceName drifted`,
    );
    assert.strictEqual(
      json.plugins?.SplashScreen?.androidScaleType,
      "CENTER_CROP",
      `${relative}: androidScaleType drifted`,
    );
    assert.strictEqual(
      json.plugins?.SplashScreen?.showSpinner,
      false,
      `${relative}: showSpinner drifted`,
    );
    assert.strictEqual(
      json.plugins?.SplashScreen?.splashFullScreen,
      false,
      `${relative}: splashFullScreen drifted`,
    );
    assert.strictEqual(
      json.plugins?.SplashScreen?.splashImmersive,
      false,
      `${relative}: splashImmersive drifted`,
    );
    assert.strictEqual(
      json.plugins?.SystemBars?.style,
      "DEFAULT",
      `${relative}: SystemBars.style drifted`,
    );
    assert.strictEqual(
      json.plugins?.SystemBars?.hidden,
      false,
      `${relative}: SystemBars.hidden drifted`,
    );
    assert.strictEqual(
      json.plugins?.SystemBars?.insetsHandling,
      "css",
      `${relative}: SystemBars.insetsHandling drifted`,
    );
    assert.strictEqual(
      json.plugins?.StatusBar?.style,
      "DEFAULT",
      `${relative}: StatusBar.style drifted`,
    );
    assert.strictEqual(
      json.plugins?.StatusBar?.backgroundColor,
      "#FFFFFF",
      `${relative}: StatusBar.backgroundColor drifted`,
    );
    assert.strictEqual(
      json.plugins?.StatusBar?.overlaysWebView,
      false,
      `${relative}: StatusBar.overlaysWebView drifted`,
    );
    assert.strictEqual(
      json.plugins?.Keyboard?.resize,
      "body",
      `${relative}: Keyboard.resize drifted`,
    );
    assert.strictEqual(
      json.plugins?.Keyboard?.style,
      "DARK",
      `${relative}: Keyboard.style drifted`,
    );
    assert.strictEqual(
      json.plugins?.Keyboard?.resizeOnFullScreen,
      true,
      `${relative}: Keyboard.resizeOnFullScreen drifted`,
    );
  }
});

test("popup: file/content are not internal schemes and print-bridge detach is sticky", () => {
  const java = read("android/app/src/main/java/com/burgonomics/MainActivity.java");
  const internal = java.slice(java.indexOf("static boolean isInternalScheme"));
  const body = internal.slice(0, internal.indexOf("\n    }"));
  assert.ok(
    !/case "file":/.test(body) && !/case "content":/.test(body),
    "file/content must not be internal schemes",
  );
  assert.ok(java.includes("printBridgeDetached"), "sticky detach flag missing");
  assert.ok(
    java.includes('"file".equals(scheme)') && java.includes('"content".equals(scheme)'),
    "file/content must detach the print bridge",
  );
});

test("customer Gradle fails closed on Release builds without google-services.json (debug unaffected)", () => {
  const gradle = read("android/app/build.gradle");
  assert.ok(gradle.includes("releaseRequested"), "release-task detection missing");
  assert.ok(
    gradle.includes("refusing to build a Release artifact"),
    "fail-closed Release guard missing",
  );
});

test("verify-release-cert.sh fails closed without a 64-hex pin", () => {
  const script = read("scripts/verify-release-cert.sh");
  assert.ok(script.includes("RELEASE_CERT_SHA256"), "pin env missing");
  assert.ok(script.includes("refusing to upload"), "fail-closed upload refusal missing");
  assert.ok(script.includes("apksigner"), "apksigner path missing");
});

// ---------------------------------------------------------------------------
// Orientation (2026-12-16): the plist used to advertise all four orientations
// for iPhone while its own comment claimed Android was unlocked, and the
// AndroidManifest actually locks portrait. iPhone is now portrait-only and the
// comment cites the real lock; the iPad array stays legal for App Review.
// ---------------------------------------------------------------------------

test("customer iPhone is portrait-only and mirrors the real Android portrait lock", () => {
  const plist = read("ios/App/App/Info.plist");
  const manifest = read("android/app/src/main/AndroidManifest.xml");
  assert.ok(
    /android:screenOrientation="portrait"/.test(manifest),
    "AndroidManifest.xml must keep the portrait lock the iOS comment cites",
  );
  assert.deepStrictEqual(plistArray(plist, "UISupportedInterfaceOrientations"), [
    "UIInterfaceOrientationPortrait",
  ]);
  // iPad keeps both orientations: App Review requires an iPad app to support
  // portrait and landscape, so only the iPhone array may be portrait-only.
  assert.deepStrictEqual(plistArray(plist, "UISupportedInterfaceOrientations~ipad").sort(), [
    "UIInterfaceOrientationLandscapeLeft",
    "UIInterfaceOrientationLandscapeRight",
    "UIInterfaceOrientationPortrait",
    "UIInterfaceOrientationPortraitUpsideDown",
  ]);
  // The stale comment shipped as a false claim about the Android build.
  assert.ok(
    !plist.includes("declares no android:screenOrientation"),
    "the contradicted orientation comment must not come back",
  );
});

// ---------------------------------------------------------------------------
// Firebase Android SDK pins (2026-12-16). The partner app used to carry a
// firebase-bom:33.4.0 while the plugins carried 25.0.1/19.0.1; the app and the
// plugins now read one variables.gradle pin and no BoM exists in either app.
// ---------------------------------------------------------------------------

const FIREBASE_PINS = {
  firebaseMessagingVersion: "25.0.1",
  firebaseAppCheckVersion: "19.0.1",
  firebaseAppCheckPlayIntegrityVersion: "19.0.1",
  firebaseAppCheckDebugVersion: "19.0.1",
};

/** The `firebase*Version = 'x.y.z'` entries declared by a variables.gradle. */
const firebasePins = (variablesGradle) =>
  Object.fromEntries(
    [...variablesGradle.matchAll(/^[ \t]*(firebase[A-Za-z]+Version)\s*=\s*'([^']+)'/gm)].map(
      (m) => [m[1], m[2]],
    ),
  );

/** Every Firebase dependency line of an app module, trimmed, without comments. */
const firebaseDependencyLines = (gradle) =>
  gradle
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^(implementation|api)\s+"com\.google\.firebase:/.test(line));

/** Non-comment lines only: pins are asserted on code, never on prose. */
const codeLines = (text) =>
  text
    .split(/\r?\n/)
    .filter((line) => !/^\s*(\/\/|#|\/\*|\*)/.test(line))
    .join("\n");

test("Firebase Android versions come from one variables.gradle pin with no BoM", () => {
  const variables = read("android/variables.gradle");
  const gradle = read("android/app/build.gradle");
  assert.deepStrictEqual(firebasePins(variables), FIREBASE_PINS);
  const gradleCode = codeLines(gradle);
  // A BoM would constrain the same artifacts to its own (older) versions and
  // hide the disagreement behind Gradle's "highest wins" rule.
  assert.ok(!/firebase-bom/.test(gradleCode), "no Firebase BoM in the app module");
  assert.ok(!/com\.google\.firebase:.*:\d/.test(gradleCode), "no hardcoded Firebase version");

  const deps = firebaseDependencyLines(gradle);
  assert.strictEqual(deps.length, 3, `expected 3 Firebase dependencies, got ${deps.join("; ")}`);
  for (const dep of deps) {
    const variable = /"com\.google\.firebase:[a-z-]+:\$(firebase[A-Za-z]+Version)"/.exec(dep);
    assert.ok(variable, `${dep} must take its version from an ext property`);
    assert.ok(FIREBASE_PINS[variable[1]], `${dep} names an undeclared variable`);
  }
});

test("the Firebase pins equal the installed Capacitor plugins' own defaults", (t) => {
  const expectations = [
    ["node_modules/@capacitor/push-notifications/android/build.gradle", "firebaseMessagingVersion"],
    [
      "node_modules/@capacitor-firebase/app-check/android/build.gradle",
      "firebaseAppCheckPlayIntegrityVersion",
    ],
    [
      "node_modules/@capacitor-firebase/app-check/android/build.gradle",
      "firebaseAppCheckDebugVersion",
    ],
  ];
  const available = expectations.filter(([relative]) => fs.existsSync(path.join(ROOT, relative)));
  if (available.length === 0) {
    t.skip("node_modules not installed; cannot cross-check the plugin defaults");
    return;
  }
  const pins = firebasePins(read("android/variables.gradle"));
  for (const [relative, key] of available) {
    const text = fs.readFileSync(path.join(ROOT, relative), "utf8");
    // plugins read rootProject.ext.<key> when present and fall back to this
    // literal otherwise; the pin replacing that literal must not change the
    // version the plugin was compiled against.
    const fallback = new RegExp(
      `${key}\\s*=\\s*project\\.hasProperty\\('${key}'\\)\\s*\\?\\s*rootProject\\.ext\\.${key}\\s*:\\s*'([^']+)'`,
    ).exec(text);
    assert.ok(fallback, `${key} not declared by ${relative}`);
    assert.strictEqual(pins[key], fallback[1], `${key} drifted from the plugin default`);
  }
});

test("the partner app declares the same Firebase pins and the same dependencies", (t) => {
  const sibling = path.resolve(ROOT, "..", "burgonomics-partner");
  const siblingVariables = path.join(sibling, "android", "variables.gradle");
  if (!fs.existsSync(siblingVariables)) {
    t.skip("partner app not checked out beside the customer app");
    return;
  }
  assert.deepStrictEqual(
    firebasePins(fs.readFileSync(siblingVariables, "utf8")),
    FIREBASE_PINS,
    "both apps must pin one Firebase stack",
  );
  assert.deepStrictEqual(
    firebaseDependencyLines(
      fs.readFileSync(path.join(sibling, "android", "app", "build.gradle"), "utf8"),
    ),
    firebaseDependencyLines(read("android/app/build.gradle")),
    "both app modules must declare the same versioned Firebase dependencies",
  );
});

// ---------------------------------------------------------------------------
// iOS Firebase SPM pin (2026-12-16): `.upToNextMajor(from: "12.7.0")` let any
// 12.x release resolve, so an unchecked-out Package.resolved could build a
// different SDK. The generator and the committed package now use `.exact`.
// ---------------------------------------------------------------------------

test("firebase-ios-sdk is an exact pin in the generator and the committed package", (t) => {
  const generator = read("scripts/configure-ios-firebase.mjs");
  const version = /export const FIREBASE_IOS_SDK_VERSION = "([^"]+)"/.exec(generator)?.[1];
  assert.ok(version, "configure-ios-firebase must export FIREBASE_IOS_SDK_VERSION");
  const generatorCode = codeLines(generator);
  assert.ok(
    !/\.upToNextMajor\(from: "/.test(generatorCode) &&
      !/\.upToNextMinor\(from: "/.test(generatorCode),
    "the generator must not write a floating major/minor Firebase requirement",
  );
  const spm = read("ios/App/CapApp-SPM/Package.swift");
  const exact = new RegExp(
    `firebase-ios-sdk\\.git", \\.exact\\("${version.replace(/\./g, "\\.")}"\\)`,
  );
  assert.ok(
    exact.test(spm),
    `committed Package.swift must pin firebase-ios-sdk .exact("${version}")`,
  );
  assert.ok(
    !/firebase-ios-sdk\.git", \.upToNextMajor/.test(spm),
    "no floating Firebase range may ship",
  );

  const sibling = path.resolve(ROOT, "..", "burgonomics-partner");
  const siblingGenerator = path.join(sibling, "scripts", "configure-ios-firebase.mjs");
  if (!fs.existsSync(siblingGenerator)) {
    t.skip("partner app not checked out beside the customer app");
    return;
  }
  const siblingVersion = /export const FIREBASE_IOS_SDK_VERSION = '([^']+)'/.exec(
    fs.readFileSync(siblingGenerator, "utf8"),
  )?.[1];
  assert.strictEqual(siblingVersion, version, "both apps must pin the same Firebase iOS SDK");
});

// ---------------------------------------------------------------------------
// iOS Capacitor SPM pin (W1-R2-F9): the committed Package.swift pinned
// `exact: "8.5.2"` while package.json declares @capacitor/ios ^8.6.0 and
// node_modules installs 8.6.0. patch-ios-spm.js validates the committed pin
// against the installed graph and fails closed on the conflict, so a fresh
// clone could not even run the patch step.
// ---------------------------------------------------------------------------

test("committed CapApp-SPM pin matches the installed @capacitor/ios", (t) => {
  const spm = read("ios/App/CapApp-SPM/Package.swift");
  const pinned = /capacitor-swift-pm\.git", exact: "([^"]+)"/.exec(spm)?.[1];
  assert.ok(pinned, "committed Package.swift must pin capacitor-swift-pm with an exact version");

  const manifest = JSON.parse(read("package.json"));
  const declared =
    manifest.devDependencies?.["@capacitor/ios"] ?? manifest.dependencies?.["@capacitor/ios"];
  assert.ok(declared, "package.json must declare @capacitor/ios");
  // A caret range's floor is the version the app is built against; the exact
  // SPM pin must not sit below it (the 8.5.2 pin was exactly that downgrade).
  const floor = declared.replace(/^[^0-9]*/, "");
  assert.equal(
    pinned,
    floor,
    `committed SPM pin ${pinned} must equal the declared @capacitor/ios floor ${floor}`,
  );

  const installedPath = path.join(ROOT, "node_modules/@capacitor/ios/package.json");
  if (!fs.existsSync(installedPath)) {
    t.skip("node_modules not installed; cannot compare the installed @capacitor/ios");
    return;
  }
  const installed = JSON.parse(fs.readFileSync(installedPath, "utf8")).version;
  assert.equal(
    pinned,
    installed,
    `committed SPM pin ${pinned} != installed @capacitor/ios ${installed} — run cap sync ios and commit the regenerated pin`,
  );
});

// ---------------------------------------------------------------------------
// W1-R2-F12 (2026-12-17): template leftovers in the native test sources.
// The instrumented test asserted `com.getcapacitor.app`, an id this app never
// publishes (build.gradle applicationId and google-services.json both say
// `com.burgonomics`), and the host unit test asserted 2 + 2.
// ---------------------------------------------------------------------------

const javaSources = (relativeDir) => {
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".java")) files.push(full);
    }
  };
  const root = path.join(ROOT, relativeDir);
  assert.ok(fs.existsSync(root), `${relativeDir} is missing`);
  walk(root);
  return files;
};

test("androidTest asserts the published application id, not the Capacitor template's", () => {
  const appId = /appId:\s*"([^"]+)"/.exec(read("capacitor.config.ts"))?.[1];
  const gradleAppId = /applicationId\s+"([^"]+)"/.exec(
    codeLines(read("android/app/build.gradle")),
  )?.[1];
  assert.ok(appId, "capacitor.config.ts must declare appId");
  assert.strictEqual(
    gradleAppId,
    appId,
    "the Gradle applicationId must equal capacitor.config.ts appId",
  );

  const files = javaSources("android/app/src/androidTest/java");
  assert.ok(files.length > 0, "no instrumented test sources found");
  for (const file of files) {
    const source = fs.readFileSync(file, "utf8");
    const relative = path.relative(ROOT, file).split(path.sep).join("/");
    assert.ok(
      !source.includes("com.getcapacitor.app"),
      `${relative} still asserts the template id`,
    );
    const pkg = /^package\s+([\w.]+);/m.exec(source)?.[1];
    assert.strictEqual(
      pkg,
      appId,
      `${relative} declares package ${pkg}, but the app publishes ${appId}`,
    );
    assert.ok(source.includes(`"${appId}"`), `${relative} must assert the real package name`);
  }
});

test("host unit tests are real assertions, not the 2 + 2 template", () => {
  for (const file of javaSources("android/app/src/test/java")) {
    const source = fs.readFileSync(file, "utf8");
    assert.ok(
      !/assertEquals\(4,\s*2\s*\+\s*2\)/.test(source),
      `${file} is still the Capacitor template test`,
    );
    assert.ok(
      !/^package com\.getcapacitor\./m.test(source),
      `${file} still uses the template package`,
    );
  }
});

// ---------------------------------------------------------------------------
// W1-R2-F13 (2026-12-17): the release buildType declared
// `proguardFiles getDefaultProguardFile(...)` while minifyEnabled was false, so
// the rules were dead config that made the build look minified.
// ---------------------------------------------------------------------------

test("release stays unminified and declares no dead proguardFiles entry", () => {
  const code = codeLines(read("android/app/build.gradle"));
  assert.match(
    code,
    /minifyEnabled\s+false/,
    "R8 stays off until a device-verified release build exists",
  );
  assert.match(code, /shrinkResources\s+false/);
  assert.ok(
    !/proguardFiles/.test(code),
    "a proguardFiles entry with minifyEnabled false is dead config; re-add it together with R8",
  );
});

// ---------------------------------------------------------------------------
// W1-R2-F14 (2026-12-17): colors.xml claimed #023020 was "the splash
// background" while the launch theme paints colorPrimary and the SplashScreen
// plugin paints #0E4825 -- a visible seam between splash and WebView.
// ---------------------------------------------------------------------------

test("Android colorPrimary is the brand green the splash is painted with", () => {
  const colors = read("android/app/src/main/res/values/colors.xml");
  const primary = /<color name="colorPrimary">(#[0-9A-Fa-f]{6})<\/color>/.exec(colors)?.[1];
  const splash = /SplashScreen:\s*\{[^}]*?backgroundColor:\s*"([^"]+)"/s.exec(
    read("capacitor.config.ts"),
  )?.[1];
  assert.ok(primary, "values/colors.xml must define colorPrimary");
  assert.ok(splash, "capacitor.config.ts must declare SplashScreen.backgroundColor");
  assert.strictEqual(
    primary.toUpperCase(),
    splash.toUpperCase(),
    "the launch theme paints colorPrimary, so it must equal the SplashScreen background",
  );

  // styles.xml is what actually puts the colour on the splash window and bars.
  const styles = read("android/app/src/main/res/values/styles.xml");
  const launch = styles.slice(styles.indexOf("AppTheme.NoActionBarLaunch"));
  assert.match(launch, /<item name="android:statusBarColor">@color\/colorPrimary<\/item>/);
  assert.match(launch, /<item name="android:navigationBarColor">@color\/colorPrimary<\/item>/);

  // A night override would give the splash a second background colour.
  const night = read("android/app/src/main/res/values-night/colors.xml");
  assert.ok(!/name="colorPrimary"/.test(night), "colorPrimary must not be overridden per theme");

  // android/app/src/main/assets/ is cap-sync build output (gitignored, absent
  // in a clean CI checkout). When a local sync exists, it must agree too.
  const generatedPath = path.join(ROOT, "android/app/src/main/assets/capacitor.config.json");
  if (fs.existsSync(generatedPath)) {
    const generated = JSON.parse(fs.readFileSync(generatedPath, "utf8"));
    assert.strictEqual(
      String(generated.plugins.SplashScreen.backgroundColor).toUpperCase(),
      primary.toUpperCase(),
      "the generated asset config drifted from capacitor.config.ts",
    );
  }
});

// ---------------------------------------------------------------------------
// W1-R2-F16 (2026-12-17): verify-release-cert.sh globbed apksigner
// lexicographically (9.0.0 sorted after 35.0.0) and used
// `keytool -printcert -jarfile` as an APK fallback, which does not verify the
// APK signature scheme at all.
// ---------------------------------------------------------------------------

test("verify-release-cert.sh picks the newest apksigner and never keytools an APK", () => {
  const code = read("scripts/verify-release-cert.sh")
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
  assert.match(
    code,
    /case "\$artifact" in\s+-?\*?\)/,
    "dash-prefixed artifact paths must be refused",
  );
  assert.match(code, /must not start with '-/, "dash-prefixed artifact refusal message missing");
  assert.match(code, /sort -V \| tail -n 1/, "apksigner must be chosen by version, newest last");
  const apkCase = code.slice(code.indexOf("*.apk)"), code.indexOf("*.aab)"));
  assert.ok(apkCase.includes("find_apksigner"), "APK branch must use the version-sorted lookup");
  assert.ok(
    !/keytool\s+-printcert/.test(apkCase),
    "keytool does not verify APK signature schemes; no APK fallback",
  );
  const aabCase = code.slice(code.indexOf("*.aab)"));
  assert.match(
    aabCase,
    /keytool -printcert -jarfile/,
    "the JAR-signed AAB is verified with keytool",
  );
  assert.match(code, /unsupported release artifact type/, "an unknown extension must fail closed");
});

// ---------------------------------------------------------------------------
// W2-R4-F1 (2026-12-17): `.gitattributes` pinned eol=lf for source/config/docs
// but left the files a POSIX shell or a native toolchain reads at the platform
// default. On this Windows machine (core.autocrlf=true) mac-build.sh, the
// scripts/*.sh helpers, scripts/*.py and android/gradlew therefore checked out
// with CRLF — and a CRLF shebang is not a shebang: `#!/bin/sh\r` asks the kernel
// for an interpreter named `/bin/sh\r`. The attribute block and the checked-out
// bytes are both asserted, because either alone is a false promise.
// ---------------------------------------------------------------------------

/** Attribute lines that must exist, with the exact dispositions they must carry. */
const LF_ATTRIBUTE_RULES = [
  "*.sh",
  "*.py",
  "gradlew",
  "*.plist",
  "*.properties",
  "*.java",
  "*.swift",
  "*.txt",
  "*.kt",
];

/** One attribute line -> { pattern, attributes:Set }. Comments/blank lines are null. */
function attributeRule(line) {
  const text = line.replace(/\r$/, "").trim();
  if (text === "" || text.startsWith("#")) return null;
  const [pattern, ...attributes] = text.split(/\s+/);
  return { pattern, attributes: new Set(attributes) };
}

test(".gitattributes pins shell, python, gradlew and native types to LF", () => {
  const rules = read(".gitattributes")
    .split("\n")
    .map(attributeRule)
    .filter((rule) => rule !== null);
  assert.ok(rules.length > 10, "the attribute file must still declare its existing rules");

  for (const pattern of LF_ATTRIBUTE_RULES) {
    const rule = rules.find((candidate) => candidate.pattern === pattern);
    assert.ok(rule, `.gitattributes must declare "${pattern}" (W2-R4-F1)`);
    assert.ok(
      rule.attributes.has("text"),
      `"${pattern}" must be declared text so the repository stores it normalised`,
    );
    assert.ok(
      rule.attributes.has("eol=lf"),
      `"${pattern}" must declare eol=lf, otherwise core.autocrlf=true decides the checkout`,
    );
  }

  // The earlier policy must survive: this block is additive, never a rewrite.
  for (const pattern of [
    "*.ts",
    "*.tsx",
    "*.js",
    "*.json",
    "*.yml",
    "*.gradle",
    "*.md",
    "*.rules",
  ]) {
    const rule = rules.find((candidate) => candidate.pattern === pattern);
    assert.ok(rule && rule.attributes.has("eol=lf"), `"${pattern}" lost its eol=lf pin`);
  }
});

/** Directories walked for native script checkouts, and their text extensions. */
const LF_SCAN_SCOPES = [
  { root: "scripts", extensions: [".sh", ".py"] },
  {
    root: "android",
    extensions: [".sh", ".properties", ".plist", ".java", ".kt"],
    names: ["gradlew"],
  },
  { root: "ios", extensions: [".sh", ".plist", ".swift", ".java", ".kt"] },
];

/** Build output and dependency trees: not the checkout, and legitimately binary-ish. */
const LF_SCAN_SKIP_DIRS = new Set([
  "node_modules",
  "build",
  ".gradle",
  ".cxx",
  "Pods",
  "DerivedData",
  "xcuserdata",
  ".idea",
]);

/** Every file under `dir` whose name/extensions match the scope. */
function scopedFiles(dir, extensions, names) {
  const found = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!LF_SCAN_SKIP_DIRS.has(entry.name)) walk(path.join(current, entry.name));
      } else if (
        names.includes(entry.name) ||
        extensions.some((extension) => entry.name.endsWith(extension))
      ) {
        found.push(path.join(current, entry.name));
      }
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return found;
}

test("scoped shell, python, gradlew and native files are checked out with LF only", () => {
  const files = [];
  for (const scope of LF_SCAN_SCOPES) {
    files.push(...scopedFiles(path.join(ROOT, scope.root), scope.extensions, scope.names || []));
  }
  for (const relative of ["mac-build.sh", "MAC_INSTRUCTIONS.txt", "NATIVE-RELEASE.md"]) {
    const full = path.join(ROOT, relative);
    if (fs.existsSync(full)) files.push(full);
  }
  assert.ok(files.length >= 10, `only ${files.length} scoped files found — the scan is vacuous`);

  const withCrlf = files
    .filter((file) => fs.readFileSync(file).includes(0x0d))
    .map((file) => path.relative(ROOT, file).split(path.sep).join("/"));
  assert.deepStrictEqual(
    withCrlf,
    [],
    "CRLF in a file a POSIX shell or native toolchain reads:\n  " +
      `${withCrlf.join("\n  ")}\n` +
      "the eol=lf attributes above fix the checkout; re-normalise the working tree " +
      "(git add --renormalize .) rather than committing CRLF bytes",
  );
});

// ---------------------------------------------------------------------------
// W6-R2-F4 (2026-12-18): tsconfig.test.json is the second program. The app
// program (tsconfig.json) typechecks src/**, so the co-located suites are
// already covered there; the test program adds what the app build must not
// carry (ES2024 lib, vitest globals) plus vitest.setup.ts and tests/ci/**, and
// the generated route tree must stay in its own include or every route module's
// createFileRoute path falls back to the `undefined` overload.
// ---------------------------------------------------------------------------

test("tsconfig.test.json typechecks the co-located suites and stays wired into CI", () => {
  // tsconfig is JSONC: strip full-line // comments before parsing.
  const config = JSON.parse(read("tsconfig.test.json").replace(/^\s*\/\/.*$/gm, ""));
  assert.equal(config.extends, "./tsconfig.json", "the test program must reuse the app options");
  assert.ok(
    !("strict" in (config.compilerOptions ?? {})),
    "the test program must not relax strictness",
  );
  const include = config.include ?? [];
  for (const entry of [
    "src/**/*.test.ts",
    "src/**/*.test.tsx",
    "src/routeTree.gen.ts",
    "vitest.setup.ts",
  ]) {
    assert.ok(include.includes(entry), `tsconfig.test.json must include ${entry}`);
  }
  assert.ok(
    include.includes("tests/ci/**/*.ts"),
    "the static CI guards stay in the test program as they gain TypeScript files",
  );
  assert.ok(
    !include.includes("tests/**/*.ts") && !include.includes("tests/**/*.tsx"),
    "the non-CI tests/** trees do not compile yet (194 pre-existing errors); widening include to " +
      "them silently turns the gate red — fix those files, then widen deliberately. " +
      "The co-located src/**/*.test.* suites are NOT the gap: tsconfig.json typechecks them, " +
      "and this program re-checks them with the vitest/ES2024 environment",
  );

  const ci = read(".github/workflows/ci.yml");
  assert.match(
    ci,
    /^ {6}- run: npx tsc -p tsconfig\.test\.json --noEmit$/m,
    "the web job must run the test program as a gate",
  );

  // Falsifiable pin on the corrected claim (W7-R2-F2): the app program's
  // `src/**/*.ts` glob is what typechecks the co-located suites. If that glob is
  // ever narrowed, the suites become an untested gap and this program is no
  // longer a re-check with a different environment.
  // tsconfig files are JSONC: drop whole comment lines only. Stripping `/*...*/`
  // by regex would eat the `/**/` inside the glob "src/**/*.ts" itself.
  const appProgram = JSON.parse(
    read("tsconfig.json")
      .split("\n")
      .filter((line) => !/^\s*(?:\/\/|\/\*|\*)/.test(line))
      .join("\n"),
  );
  assert.ok(
    (appProgram.include ?? []).includes("src/**/*.ts"),
    "tsconfig.json must keep typechecking src/** — that glob is what covers src/**/*.test.*",
  );
});

// ---------------------------------------------------------------------------
// W6-R2-F1 (2026-12-18): AI Studio scaffold leftovers. `firebase-applet-config.json`
// carried a Google API key for the stale `snappy-splice-9pt51` project and
// `metadata.json` was referenced by nothing in the tree; both are deleted and
// ignored so a scaffold re-run cannot silently re-commit them.
// ---------------------------------------------------------------------------

test("AI Studio scaffold files stay out of the tree and ignored", () => {
  const ignore = read(".gitignore");
  for (const file of ["firebase-applet-config.json", "metadata.json"]) {
    assert.ok(
      !fs.existsSync(path.join(ROOT, file)),
      `${file} must stay deleted: it is stale scaffold output, not app config`,
    );
    // W7-R2-F8: anchored to the repo root. Unanchored, these also ignored
    // public/metadata.json and any nested file of the same name, so a real
    // asset of that name could never be committed.
    assert.match(
      ignore,
      new RegExp(`^/${file.replace(/\./g, "\\.")}$`, "m"),
      `/${file} must be gitignored at the repo root so a re-run cannot re-add it`,
    );
  }
});

// ---------------------------------------------------------------------------
// W6-R2-F2 (2026-12-18): mac-build.sh told the operator to hand-edit a TEAMID
// placeholder inside public/.well-known/apple-app-site-association. That file
// never exists in the tree — scripts/generate-aasa.mjs writes it only from a
// real TEAM_ID and rejects/deletes placeholders — so the instruction described
// a step that cannot work. The echo block must name the generator contract.
// ---------------------------------------------------------------------------

test("mac-build.sh documents the TEAM_ID generator contract, not a file hand-edit", () => {
  const script = read("mac-build.sh");
  assert.ok(
    !script.includes("Replace the TEAMID placeholder"),
    "the AASA is generated from TEAM_ID; there is no committed placeholder to edit",
  );
  assert.match(
    script,
    /TEAM_ID=[A-Z0-9]{10} npm run build:mobile/,
    "must show the real invocation",
  );
  assert.match(script, /scripts\/generate-aasa\.mjs/, "must name the generator that owns the file");
  assert.match(
    read(".gitignore"),
    /^public\/\.well-known\/apple-app-site-association$/m,
    "the generated AASA stays gitignored: a placeholder must never be committed",
  );
  // W7-R2-F1: the documented literal must be a value the generator REJECTS.
  // `TEAM_ID=AB12CD34EF` was a shape-valid, REVIEWER-PASSING id, so an operator
  // who copied the guide published a fabricated team id that bound nothing.
  // `YOURTEAMID` is 10 chars but contains TEAMID, which scripts/generate-aasa.mjs
  // refuses; scripts/generate-aasa.test.mjs re-runs that check over the docs.
  assert.match(
    script,
    /TEAM_ID=YOURTEAMID npm run build:mobile/,
    "the shell guide must show the self-invalidating placeholder, not a plausible id",
  );
  assert.ok(
    !/TEAM_ID=AB12CD34EF/.test(script),
    "a shape-valid example id must not appear in operator instructions",
  );
  // The Mac guide is the operator-facing source of the same contract.
  const macInstructions = read("MAC_INSTRUCTIONS.txt");
  assert.match(macInstructions, /TEAM_ID=YOURTEAMID npm run build:mobile/);
  assert.ok(
    !/TEAM_ID=AB12CD34EF/.test(macInstructions),
    "MAC_INSTRUCTIONS.txt must not document a copy-pastable fabricated team id",
  );
  // NATIVE-RELEASE.md documents the variable but no literal: if it ever gains
  // one, the generator-contract guard in scripts/generate-aasa.test.mjs covers it.
  assert.ok(
    !/TEAM_ID=AB12CD34EF/.test(read("NATIVE-RELEASE.md")),
    "NATIVE-RELEASE.md must not document a copy-pastable fabricated team id",
  );
});

// ---------------------------------------------------------------------------
// W6-R2-F5 (2026-12-18): the dependency policy named firebase-tools 15.30.2 /
// 15.32.1 while the lock resolved 15.35.0 and the emulator lane pins 15.34.2.
// Prose that contradicts the guard is how an operator ends up "fixing" a
// version that was never installed.
// ---------------------------------------------------------------------------

test("dependency policy names the real firebase-tools triad", () => {
  const doc = read("docs/customer-dependency-policy.md");
  const locked = JSON.parse(read("package-lock.json")).packages["node_modules/firebase-tools"]
    .version;
  const declared = JSON.parse(read("package.json")).devDependencies["firebase-tools"];
  const lanePin = /firebase-tools@(\d+\.\d+\.\d+)/.exec(
    read(".github/workflows/customer-emulator-lane.yml"),
  )?.[1];
  assert.ok(locked, "firebase-tools must be resolved in the lock");
  assert.ok(lanePin, "the emulator lane must pin firebase-tools exactly");
  assert.equal(
    declared.replace(/^[^0-9]*/, ""),
    locked,
    `package.json declares ${declared} but the lock resolved ${locked}`,
  );

  assert.ok(!/15\.30\.2|15\.32\.1/.test(doc), "no superseded firebase-tools version may remain");
  assert.ok(doc.includes(`**${locked}**`), `the policy must name the locked ${locked}`);
  assert.ok(doc.includes(`**${lanePin}**`), `the policy must name the lane pin ${lanePin}`);
  assert.match(
    doc,
    /cross-repo tool contract/,
    "the lane pin needs its reason: it is the cross-repo tool contract, not a stale lock",
  );

  // W7-R2-F5: the same stale numbers survived in the executable policy module
  // and its guard header, where no prose scan reached them. Prose in a module
  // comment is still the version an operator trusts, so the forbidden values
  // apply to the code as well as the doc.
  for (const relative of [
    "scripts/customer-dependency-policy.mjs",
    "scripts/customer-dependency-guards.test.mjs",
  ]) {
    const text = read(relative);
    assert.ok(
      !/15\.30\.2|15\.32\.1/.test(text),
      `${relative} still names a superseded firebase-tools version; the resolved one is ${locked}`,
    );
  }
  assert.match(
    read("scripts/customer-dependency-policy.mjs"),
    new RegExp(`firebase-tools ${locked.replace(/\./g, "\\.")}`),
    "the policy module must cite the resolved parent, not only the doc",
  );
});

// ---------------------------------------------------------------------------
// W6-R2-F6 (2026-12-18): README and capacitor.config.ts described the frontend
// as TanStack Start with SSR/Nitro, pinned a stale "200 tests / 33 suites", and
// linked to `file:///c:/Users/...` paths that only resolve on one machine.
// ---------------------------------------------------------------------------

test("docs describe the static Vite SPA and link with repo-relative paths", () => {
  const readme = read("README.md");
  const capacitor = read("capacitor.config.ts");
  const eslintConfig = read("eslint.config.js");
  for (const [name, text] of [
    ["README.md", readme],
    ["capacitor.config.ts", capacitor],
    // W9-R2-F2: the lint config's own `no-restricted-imports` message told the
    // reader this app was TanStack Start and to mark server modules with
    // @tanstack/react-start/server-only — a package this SPA must never carry.
    ["eslint.config.js", eslintConfig],
  ]) {
    for (const claim of [
      /TanStack Start/,
      /\bNitro\b/,
      /\bSSR\b/,
      /server-rendered (?:app|frontend)/,
      /@tanstack\/react-start/,
    ]) {
      assert.ok(
        !claim.test(text),
        `${name} still claims ${claim}: the app is a static Vite SPA packaged by Capacitor`,
      );
    }
  }
  assert.match(readme, /single-page app/i, "README must state the real architecture");
  assert.match(capacitor, /static Vite single-page app/, "capacitor.config.ts must match it");
  // The ban on `server-only` stays (the package breaks a browser bundle), but its
  // reason is the missing server boundary, not a Start convention.
  assert.match(
    eslintConfig,
    /no server runtime and no .*server-only/,
    "eslint.config.js must state the real reason: a static SPA has no server boundary",
  );

  // A test count in prose drifts on the first added test; the script is the source.
  assert.ok(
    !/\b200 (?:automated )?tests\b|\b33 test suites\b/.test(readme),
    "README must not pin a test count — point at `npm test` instead",
  );
  assert.match(readme, /npm test/, "README must point at the package script");

  // Absolute Windows file URLs break for every other checkout and for GitHub.
  assert.ok(!/file:\/\/\/c:\/Users/i.test(readme), "README must not link file:///c:/Users paths");

  // W9-R2-F1: README linked `../RELEASE_AND_INTEGRATION_GUIDE.md` and
  // `../STORE_SUBMISSION_GUIDE.md`, which exist only in the monorepo parent. A
  // standalone clone resolved neither, which is the same dead-link class the
  // AGENTS.md guard already fixed for the workspace docs. Every Markdown link in
  // README must now resolve INSIDE this clone; the parent-only guides may appear
  // only as plain backticked paths under the labelled workspace block.
  assert.ok(
    !/\]\(\.\.\//.test(readme),
    "README must not link ../ paths: they do not exist in a standalone clone",
  );
  const links = [...readme.matchAll(/\]\(([^)\s]+)\)/g)]
    .map((match) => match[1])
    .filter((target) => !/^(?:https?:|mailto:|#)/.test(target))
    .map((target) => target.split("#")[0]);
  assert.ok(links.length >= 2, `expected README's in-repo links, saw ${links.length}`);
  for (const target of links) {
    const resolved = path.resolve(ROOT, target);
    assert.ok(
      resolved === ROOT || resolved.startsWith(ROOT + path.sep),
      `${target} escapes the repository root; a standalone clone cannot resolve it`,
    );
    assert.ok(fs.existsSync(resolved), `${target} does not exist inside this clone`);
  }
  assert.match(
    readme,
    /Workspace-level only \(not in this clone\)/,
    "the parent-workspace guides need the explicit label so a reader knows why they are paths",
  );
  for (const workspaceDoc of [
    "../RELEASE_AND_INTEGRATION_GUIDE.md",
    "../STORE_SUBMISSION_GUIDE.md",
  ]) {
    assert.ok(
      readme.includes(`\`${workspaceDoc}\``),
      `${workspaceDoc} must be listed as a plain backticked path`,
    );
    assert.ok(
      !readme.includes(`](${workspaceDoc})`),
      `${workspaceDoc} must NOT be a Markdown link: it does not exist in this clone`,
    );
  }

  // The same provenance claim lived in the assetlinks generator's header, which
  // said the pins were "recorded in the repository (STORE_SUBMISSION_GUIDE.md)".
  const assetlinks = read("scripts/generate-assetlinks.mjs");
  assert.ok(
    !/recorded in the repository \(STORE_SUBMISSION_GUIDE\.md/.test(assetlinks),
    "the assetlinks header must not claim the store guide ships in this repository",
  );
  if (assetlinks.includes("STORE_SUBMISSION_GUIDE.md")) {
    assert.match(
      assetlinks,
      /STORE_SUBMISSION_GUIDE\.md`?[^.\n]*(?:parent workspace|not in this clone)/,
      "a mention of the store guide must say it is workspace-level, not in this clone",
    );
  }
});

// ---------------------------------------------------------------------------
// W7-R2-F6 (2026-12-18): the meta CSP sponsored bare `https:` and `data:` in
// default-src. default-src is the fallback for every fetch directive the policy
// does not name, so those two schemes authorised arbitrary remote script, frame
// and worker origins — laxer than the hosting header, which is `default-src
// 'self'`. Each origin the app actually needs is named on its own directive.
// ---------------------------------------------------------------------------

/** Parse a CSP header/meta policy into directive -> sources. */
function parseCsp(policy) {
  const directives = new Map();
  for (const part of policy.split(";")) {
    const [name, ...sources] = part.trim().split(/\s+/);
    if (name) directives.set(name.toLowerCase(), sources);
  }
  return directives;
}

test("index.html meta CSP falls back to 'self', not to whole schemes", () => {
  const html = read("index.html");
  const meta = /http-equiv="Content-Security-Policy"[\s\S]*?content="([^"]+)"/.exec(html);
  assert.ok(meta, "index.html must keep a meta CSP");
  const directives = parseCsp(meta[1]);
  const defaultSrc = directives.get("default-src") ?? [];

  assert.ok(defaultSrc.includes("'self'"), "default-src must keep 'self'");
  assert.ok(
    defaultSrc.includes("capacitor://localhost"),
    "the packaged WebView serves the shell from capacitor://localhost",
  );
  for (const scheme of ["https:", "http:", "data:", "blob:", "filesystem:", "*"]) {
    assert.ok(
      !defaultSrc.includes(scheme),
      `default-src must not sponsor the bare ${scheme} scheme: a remote origin belongs on the ` +
        "directive that uses it (script-src / img-src / connect-src / frame-src)",
    );
  }

  // What the app really loads must still be allowed by NAME, or this guard
  // becomes a ban on working features.
  const sources = (name) => directives.get(name) ?? [];
  assert.ok(sources("img-src").includes("data:"), "data: image placeholders stay allowed");
  assert.ok(sources("img-src").includes("blob:"), "ticket attachment previews need blob: images");
  assert.ok(sources("img-src").includes("https:"), "remote outlet/menu images stay allowed");
  assert.ok(
    sources("connect-src").includes("https://api.razorpay.com"),
    "Razorpay payment calls stay allowed",
  );
  assert.ok(
    sources("connect-src").includes("https://nominatim.openstreetmap.org"),
    "address geocoding stays allowed",
  );

  // W8-R2-F4: connect-src may not sponsor a bare scheme either. The bare `wss:`
  // it used to carry authorised EVERY secure WebSocket origin, while the
  // hosting header names only `wss://*.firebaseio.com` (the Firestore channel).
  // A fetch directive that names its origins must not also open a whole scheme.
  const connect = sources("connect-src");
  for (const bare of ["wss:", "ws:", "https:", "http:", "data:", "blob:", "filesystem:", "*"]) {
    assert.ok(
      !connect.includes(bare),
      `connect-src must not sponsor the bare ${bare} scheme; name the origin instead`,
    );
  }
  assert.ok(
    connect.includes("wss://*.firebaseio.com"),
    "Firestore's socket channel stays allowed by name (hosting-header parity)",
  );
  // W17: App Check's reCAPTCHA v3 provider is wired on web when
  // VITE_RECAPTCHA_SITE_KEY is set; its script loads from www.google.com and
  // token XHRs go to www.google.com and *.gstatic.com. If script-src/frame-src
  // sponsor the provider, connect-src must name both origins (the hosting
  // header already allows them; the deployed policy is the intersection).
  const recaptchaSponsors = [...sources("script-src"), ...sources("frame-src")];
  assert.ok(
    recaptchaSponsors.some((source) =>
      /^https:\/\/(?:www\.google\.com|recaptcha\.google\.com|www\.gstatic\.com)$/.test(source),
    ),
    "reCAPTCHA script/frame origins stay pinned in the CSP",
  );
  for (const origin of ["https://www.google.com", "https://*.gstatic.com"]) {
    assert.ok(
      connect.includes(origin),
      `App Check reCAPTCHA v3 requires connect-src ${origin} or web attestation is blocked`,
    );
  }
  // Standalone clone: the hosting config lives in the parent workspace, so pin
  // the complete origin set here. A new remote origin has to be added here on
  // purpose — the check never passes by defaulting to a scheme.
  const ALLOWED_CONNECT = new Set([
    "'self'",
    "capacitor://localhost",
    "https://*.razorpay.com",
    "https://api.razorpay.com",
    "https://lumberjack.razorpay.com",
    "https://*.firebaseio.com",
    "https://*.googleapis.com",
    "https://*.cloudfunctions.net",
    "https://www.google.com",
    "https://*.gstatic.com",
    "https://nominatim.openstreetmap.org",
    "wss://*.firebaseio.com",
  ]);
  assert.ok(connect.length >= 8, `only ${connect.length} connect-src sources — vacuous`);
  const unexpected = connect.filter((source) => !ALLOWED_CONNECT.has(source));
  assert.deepStrictEqual(
    unexpected,
    [],
    "connect-src gained an origin outside the reviewed set; add it deliberately (and to the hosting header)",
  );

  // W23-R2-F08: script-src/frame-src were only checked for the PRESENCE of a few
  // origins, so appending https://attacker.example passed. Pin the complete
  // reviewed sets like connect-src, with negative fixtures proving the check
  // rejects an injected origin.
  const unexpectedCspSources = (list, allowed) => list.filter((source) => !allowed.has(source));

  const ALLOWED_SCRIPT = new Set([
    "'self'",
    "https://checkout.razorpay.com",
    "https://*.razorpay.com",
    "https://apis.google.com",
    "https://www.google.com",
    "https://recaptcha.google.com",
    "https://www.gstatic.com",
  ]);
  const scriptSrc = sources("script-src");
  assert.ok(scriptSrc.length >= 5, `only ${scriptSrc.length} script-src sources — vacuous`);
  assert.deepStrictEqual(
    unexpectedCspSources(scriptSrc, ALLOWED_SCRIPT),
    [],
    "script-src gained an origin outside the reviewed set; add it deliberately (and to the hosting header)",
  );

  const ALLOWED_FRAME = new Set([
    "'self'",
    "https://checkout.razorpay.com",
    "https://*.razorpay.com",
    "https://*.firebaseapp.com",
    "https://www.google.com",
    "https://recaptcha.google.com",
  ]);
  const frameSrc = sources("frame-src");
  assert.ok(frameSrc.length >= 4, `only ${frameSrc.length} frame-src sources — vacuous`);
  assert.deepStrictEqual(
    unexpectedCspSources(frameSrc, ALLOWED_FRAME),
    [],
    "frame-src gained an origin outside the reviewed set; add it deliberately (and to the hosting header)",
  );

  const ALLOWED_WORKER = new Set(["'self'"]);
  assert.deepStrictEqual(
    unexpectedCspSources(sources("worker-src"), ALLOWED_WORKER),
    [],
    "worker-src must stay 'self' (the messaging service worker is same-origin)",
  );

  const ALLOWED_IMG = new Set(["'self'", "data:", "blob:", "https:"]);
  assert.deepStrictEqual(
    unexpectedCspSources(sources("img-src"), ALLOWED_IMG),
    [],
    "img-src gained a scheme/origin outside the reviewed set",
  );

  // Negative fixtures: the check must reject an injected origin instead of
  // passing because the reviewed origins are still present.
  assert.deepStrictEqual(
    unexpectedCspSources([...scriptSrc, "https://attacker.example"], ALLOWED_SCRIPT),
    ["https://attacker.example"],
  );
  assert.deepStrictEqual(
    unexpectedCspSources(
      parseCsp("frame-src 'self' https://attacker.example").get("frame-src"),
      ALLOWED_FRAME,
    ),
    ["https://attacker.example"],
  );

  // Hosting parity: every origin the meta policy allows is also named by the
  // deployed hosting header, so the packaged WebView cannot be laxer than the
  // served site. The root firebase.json only exists in the monorepo checkout;
  // a standalone app clone still gets the bare-scheme rule above.
  const hostingConfig = path.resolve(ROOT, "..", "firebase.json");
  if (fs.existsSync(hostingConfig)) {
    const hosting = JSON.parse(fs.readFileSync(hostingConfig, "utf8"));
    const policies = [];
    const collect = (node) => {
      if (typeof node === "string") {
        if (node.includes("default-src")) policies.push(node);
      } else if (node && typeof node === "object") {
        for (const value of Object.values(node)) collect(value);
      }
    };
    collect(hosting.hosting);
    const hostingConnect = new Set(
      policies.flatMap((policy) => parseCsp(policy).get("connect-src") ?? []),
    );
    assert.ok(hostingConnect.size > 0, "the hosting CSP must be parseable");
    // capacitor://localhost only exists inside the packaged WebView shell.
    const webviewOnly = new Set(["capacitor://localhost"]);
    const missing = connect.filter(
      (source) => !webviewOnly.has(source) && !hostingConnect.has(source),
    );
    assert.deepStrictEqual(
      missing,
      [],
      "index.html connect-src must be a subset of the hosting header's origins",
    );
  }
  assert.ok(sources("script-src").includes("https://checkout.razorpay.com"), "checkout.js");
  assert.ok(sources("frame-src").includes("https://*.razorpay.com"), "Razorpay iframe");
  assert.ok(
    sources("worker-src").includes("'self'"),
    "worker-src 'self' keeps /firebase-messaging-sw.js registerable now that default-src no " +
      "longer sponsors https:",
  );
  assert.ok(sources("object-src").includes("'none'"), "object-src stays 'none'");
  assert.ok(sources("base-uri").includes("'self'"), "base-uri stays 'self'");
});

// ---------------------------------------------------------------------------
// W7-R2-F7 (2026-12-18): generate-assetlinks.test.mjs described the Android App
// Links host as burgonomics.com. Only burgonomics.web.app serves OUR association
// documents; burgonomics.com is unattached and answers with the SPA shell, so a
// comment naming it teaches the next operator the wrong host.
// ---------------------------------------------------------------------------

test("the App Links guard names burgonomics.web.app as the only host", () => {
  const source = read("scripts/generate-assetlinks.test.mjs");
  assert.ok(
    !source.includes("burgonomics.com link"),
    "the header comment must not claim a burgonomics.com App Link",
  );
  assert.match(
    source,
    /burgonomics\.web\.app link/,
    "the header comment must name the deployed hosting origin",
  );
  const declared = [...source.matchAll(/burgonomics\.(?:com|web\.app|netlify\.app)/g)].map(
    ([host]) => host,
  );
  assert.deepStrictEqual(
    [...new Set(declared)],
    ["burgonomics.web.app"],
    "no other host may appear as an App Link host in the assetlinks guard",
  );
});

// ---------------------------------------------------------------------------
// W7-R2-F8 (2026-12-18): the .gitignore entries for the AI Studio scaffold
// leftovers were unanchored, so `metadata.json` also ignored public/metadata.json
// and any other nested file of that name. Anchored to the repo root only.
// ---------------------------------------------------------------------------

test("the scaffold ignore entries are anchored to the repo root", () => {
  const ignore = read(".gitignore");
  for (const file of ["firebase-applet-config.json", "metadata.json"]) {
    assert.match(
      ignore,
      new RegExp(`^/${file.replace(/\./g, "\\.")}$`, "m"),
      `/${file} must be ignored at the repository root`,
    );
    assert.ok(
      !new RegExp(`^${file.replace(/\./g, "\\.")}$`, "m").test(ignore),
      `${file} must not also be ignored unanchored: that hides nested files of the same name`,
    );
  }

  // A nested file of the same name must be committable. git is the only honest
  // oracle for gitignore semantics, so ask it (skipped outside a git checkout).
  const gitDir = spawnSync("git", ["rev-parse", "--git-dir"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  if (gitDir.status === 0) {
    for (const nested of ["public/metadata.json", "public/firebase-applet-config.json"]) {
      const result = spawnSync("git", ["check-ignore", "-q", nested], { cwd: ROOT });
      assert.notStrictEqual(
        result.status,
        0,
        `${nested} must not be ignored; only the repo-root scaffold file is`,
      );
    }
    for (const root of ["metadata.json", "firebase-applet-config.json"]) {
      const result = spawnSync("git", ["check-ignore", "-q", root], { cwd: ROOT });
      assert.strictEqual(result.status, 0, `${root} must stay ignored at the repo root`);
    }
  }
});

// ---------------------------------------------------------------------------
// 2026-12-21 security audit: common credential filenames had no ignore rules,
// so a downloaded .pem/.pfx key, an .npmrc registry token, or a Firebase admin
// SDK / service-account JSON appeared as a commit candidate. The root .npmrc is
// intentionally tracked; an ignore rule cannot untrack a committed file.
// ---------------------------------------------------------------------------

test("credential key material and service-account files stay gitignored", () => {
  const patterns = read(".gitignore")
    .split(/\r?\n/)
    .map((line) => line.trim());
  for (const required of [
    "*.pem",
    "*.pfx",
    ".npmrc",
    "*firebase-adminsdk*.json",
    "*service[-_]account*.json",
    "*[Ss]ervice[Aa]ccount*.json",
  ]) {
    assert.ok(
      patterns.includes(required),
      `.gitignore must ignore ${required} (credential material, never source)`,
    );
    assert.ok(!patterns.includes(`!${required}`), `.gitignore must not re-include ${required}`);
  }
  assert.ok(patterns.includes("!.env.example"), ".gitignore must keep .env.example committable");
});

// ---------------------------------------------------------------------------
// W7-R7-F7 (2026-12-18): AGENTS.md linked the workspace docs with absolute
// `file:///c:/Users/...` URLs, which resolve on exactly one machine. Relative
// links from the app repo root work in every checkout.
//
// W8-R2-F5 (2026-12-18): `../GEMINI.md` and friends are NOT part of a standalone
// clone of this repository — the customer app repo is deployed on its own, and
// only the monorepo parent has those files. They may therefore only be named as
// plain paths in the explicitly labelled workspace block, never as Markdown
// links; every Markdown link must resolve INSIDE this clone.
// ---------------------------------------------------------------------------

/** Markdown link targets in `agents` that point at a local (non-URL) path. */
function localMarkdownLinks(agents) {
  return [...agents.matchAll(/\]\(([^)\s]+)\)/g)]
    .map((match) => match[1])
    .filter((target) => !/^(?:https?:|mailto:|#)/.test(target))
    .map((target) => target.split("#")[0]);
}

test("AGENTS.md is standalone-safe: in-repo links resolve, parent docs are paths", () => {
  const agents = read("AGENTS.md");
  assert.ok(
    !/file:\/\/\/[A-Za-z]:\//.test(agents),
    "AGENTS.md must not link file:///c:/... paths: they only resolve on one machine",
  );

  const links = localMarkdownLinks(agents);
  assert.ok(
    links.length >= 4,
    `expected the in-repo documentation links, saw ${links.length} — the guard would be vacuous`,
  );
  for (const target of links) {
    const resolved = path.resolve(ROOT, target);
    assert.ok(
      resolved === ROOT || resolved.startsWith(ROOT + path.sep),
      `${target} escapes the repository root; a standalone clone cannot resolve it`,
    );
    assert.ok(
      fs.existsSync(resolved),
      `${target} does not exist inside this clone; AGENTS.md must not link dead files`,
    );
  }
  for (const target of [
    "README.md",
    "NATIVE-RELEASE.md",
    "docs/customer-dependency-policy.md",
    "MAC_INSTRUCTIONS.txt",
  ]) {
    assert.ok(links.includes(target), `AGENTS.md must link ${target} inside the repository`);
  }

  // The workspace-level docs are named, not linked, under a labelled block.
  assert.match(
    agents,
    /Workspace-level only \(not in this clone\)/,
    "the parent-workspace docs need the explicit label so a reader knows why they are not links",
  );
  for (const workspaceDoc of [
    "../GEMINI.md",
    "../CONTEXT.md",
    "../_config/",
    "../references/",
    "../stages/",
  ]) {
    assert.ok(
      agents.includes(`\`${workspaceDoc}\``),
      `${workspaceDoc} must be listed as a plain backticked path`,
    );
    assert.ok(
      !agents.includes(`](${workspaceDoc})`),
      `${workspaceDoc} must NOT be a Markdown link: it does not exist in this clone`,
    );
  }
});

// ===========================================================================
// WAVE 8 (2026-12-18) — operator-doc, CSP and native-truth guards.
//
// Each of these fixes replaced prose/config that told an operator something the
// code does not do. The guard pins both halves: the corrected text AND the code
// behaviour it now claims, so the next edit cannot quietly re-introduce the
// contradiction.
// ===========================================================================

// ---------------------------------------------------------------------------
// W8-R2-F1: `.env.example` said "Without the flag (default) the app runs fully
// on the offline mock gateway." No mock exists in this bundle, and after
// W8-R1-F6 there is no customer Petpooja gateway at all (the singleton threw at
// import time; POS/KOT work is server-owned). The example must state the
// server-owned contract, and that it is a staging template whose project id and
// placeholder key the production gate refuses.
// ---------------------------------------------------------------------------

test(".env.example states the server-owned Petpooja contract, not a mock gateway", () => {
  const example = read(".env.example");
  const lower = example.toLowerCase();
  for (const stale of ["mock gateway", "offline mock"]) {
    assert.ok(
      !lower.includes(stale),
      `.env.example still claims "${stale}": there is no client gateway and no mock in the bundle`,
    );
  }
  assert.match(lower, /vite_petpooja_enabled=true/, "must show the flag that goes live");
  for (const key of ["petpooja_app_key", "petpooja_app_secret", "petpooja_access_token"]) {
    assert.ok(lower.includes(key), `must name the server-side ${key.toUpperCase()}`);
  }
  assert.match(
    lower,
    /server-owned|no client .*integration/i,
    "must state that POS is server-owned",
  );
  assert.match(lower, /no mock/, "must state there is no mock fallback");
  assert.match(
    lower,
    /nothing is faked|no silent success/,
    "must state that an unset flag produces no fake success",
  );

  // This file is a staging/dev template, and the production gate refuses it.
  assert.ok(
    example.includes("burgonomics-prod"),
    "must name the production project id the release gate requires",
  );
  assert.ok(
    example.includes("/^rzp_live_[A-Za-z0-9]{8,}$/"),
    "must show the live-key shape production requires, so the placeholder key is not mistaken for one",
  );

  // The described tree is the shipped one: no client gateway module at all.
  assert.ok(
    !fs.existsSync(path.join(ROOT, "src", "core", "integrations", "petpooja")),
    "there must be no customer Petpooja gateway module: POS work is server-owned",
  );
  const barrel = read("src/core/integrations/index.ts");
  assert.ok(
    !/export\s+\*\s+as\s+petpooja|from\s+"\.\/petpooja"/.test(barrel),
    "the integrations barrel must not re-export a Petpooja client module",
  );
  const releaseConfig = read("scripts/release-config.ts");
  assert.match(releaseConfig, /burgonomics-prod/, "the production project id must be allowlisted");
  assert.match(releaseConfig, /rzp_live_/, "the production live-key rule must exist");
});

// ---------------------------------------------------------------------------
// W27-R2-P3: `.env.example`'s header claimed every key was read by
// src/core/config/env.ts, but firebase.ts reads the VITE_FIREBASE_* set (plus
// VITE_RECAPTCHA_SITE_KEY) and functionsBase.ts reads VITE_FUNCTIONS_API_URL,
// VITE_PETPOOJA_PROXY_URL, VITE_FIREBASE_PROJECT_ID and
// VITE_PAYMENTS_API_BASE_URL. The header names all three readers now, and this
// guard keeps the documented set honest: a key nobody under src/core/config/
// reads is a lie in the template.
// ---------------------------------------------------------------------------

/** VITE_* tokens documented in a .env.example body (comments included). */
function documentedViteKeys(text) {
  const found = String(text).match(/\bVITE_[A-Z0-9]+(?:_[A-Z0-9]+)*\b/g) ?? [];
  return [...new Set(found)];
}

/** Documented keys no config source names (empty means clean). */
function documentedKeysWithoutReader(exampleText, configSources) {
  return documentedViteKeys(exampleText).filter(
    (key) => !configSources.some((source) => source.includes(key)),
  );
}

test(".env.example documents only VITE_* keys the src/core/config modules read", () => {
  const configDir = path.join(ROOT, "src", "core", "config");
  const configSources = fs
    .readdirSync(configDir)
    .filter((name) => /\.ts$/.test(name) && !/\.test\.ts$/.test(name))
    .map((name) => fs.readFileSync(path.join(configDir, name), "utf8"));
  assert.ok(configSources.length >= 3, "env.ts, firebase.ts and functionsBase.ts must be scanned");

  const example = read(".env.example");
  const keys = documentedViteKeys(example);
  assert.ok(keys.length >= 25, `only ${keys.length} documented VITE_* keys found`);
  assert.deepStrictEqual(
    documentedKeysWithoutReader(example, configSources),
    [],
    "every VITE_* key documented in .env.example must be read by a src/core/config module",
  );

  // The three readers the header names are real files, and the keys that moved
  // the header's claim are still read there.
  for (const reader of ["env.ts", "firebase.ts", "functionsBase.ts"]) {
    assert.ok(fs.existsSync(path.join(configDir, reader)), `${reader} must exist`);
  }
  const configText = configSources.join("\n");
  for (const key of [
    "VITE_RECAPTCHA_SITE_KEY",
    "VITE_FUNCTIONS_API_URL",
    "VITE_PETPOOJA_PROXY_URL",
  ]) {
    assert.ok(configText.includes(key), `${key} must still be read under src/core/config/`);
  }
  assert.deepStrictEqual(
    documentedKeysWithoutReader("VITE_APP_ENV=x\nVITE_DEFINITELY_NOT_READ=y\n", configSources),
    ["VITE_DEFINITELY_NOT_READ"],
    "a documented key with no reader must fail the guard",
  );
});

// ---------------------------------------------------------------------------
// W8-R2-F2: README §5/§6 described repositories as "mock today, api later",
// a `RepositoryVariant` switch and a fetch dispatcher that is "intentionally
// not wired". The shipped app reads Firestore/Cloud Functions through real
// repositories, persists its stores, and sends every HTTP call through
// `fetchWithTimeout` + `HttpClient` interceptors.
// ---------------------------------------------------------------------------

/** Every file under `dir` whose name matches `pattern` (recursive). */
function filesUnder(dir, pattern) {
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...filesUnder(full, pattern));
    else if (pattern.test(entry.name)) found.push(full);
  }
  return found;
}

test("README describes the live backend wiring, not a mock or an unwired dispatcher", () => {
  const readme = read("README.md");
  const staleClaims = [
    [/mock today/i, "repositories are the live implementation"],
    [/RepositoryVariant/, "there is no mock/api variant switch to select"],
    [/mock\s*\|\s*api/i, "there is no mock/api variant switch to select"],
    [/intentionally not wired/i, "the fetch pipeline is the shipped transport"],
    [/fetch dispatcher/i, "the transport is HttpClient over fetchWithTimeout"],
    [/leave a slot for the API impl/i, "the API implementation is the only one"],
  ];
  for (const [claim, why] of staleClaims) {
    assert.ok(!claim.test(readme), `README still claims ${claim}: ${why}`);
  }

  // What it must describe instead.
  assert.match(readme, /Firestore/, "must describe the Firestore-backed reads/writes");
  assert.match(readme, /persist/i, "must describe the persisted store state");
  assert.match(readme, /fetchWithTimeout/, "must name the real fetch wrapper");
  assert.match(readme, /AbortController/, "must describe the request timeout mechanism");
  assert.match(readme, /interceptor/i, "must describe the interceptor chain");

  // The code agrees with the prose.
  const httpClient = read("src/core/network/httpClient.ts");
  assert.match(httpClient, /AbortController/, "HttpClient must enforce a timeout");
  assert.match(httpClient, /fetchWithTimeout/, "fetchWithTimeout must be the transport");
  const menuService = read("src/features/menu/services/menuService.ts");
  assert.match(menuService, /@\/core\/config\/firebase/, "menu reads go through Firestore");
  assert.match(menuService, /onSnapshot|getDocs/, "menu reads must be real Firestore calls");

  // No `mock | api` variant type survives anywhere in the app source.
  const sources = filesUnder(path.join(ROOT, "src"), /\.tsx?$/);
  assert.ok(sources.length > 100, `only ${sources.length} source files scanned — vacuous`);
  const offenders = sources.filter((file) =>
    /RepositoryVariant/.test(fs.readFileSync(file, "utf8")),
  );
  assert.deepStrictEqual(
    offenders,
    [],
    "a mock/api repository variant switch must not exist in src/",
  );
});

// ---------------------------------------------------------------------------
// W8-R2-F3: mac-build.sh demanded CocoaPods (the project is SPM-only: no
// Podfile, no .xcworkspace) and repeated a false "8.5.2 exact vs 8.5.0 exact"
// conflict. The manifests declare a `from: "8.0.0"` range that admits the
// installed 8.6.0, and patch-ios-spm.js VALIDATES the graph instead of
// re-pinning it. MAC_INSTRUCTIONS.txt already states this truth.
// ---------------------------------------------------------------------------

test("mac-build.sh needs no CocoaPods and documents the real SPM range validation", () => {
  const script = read("mac-build.sh");
  assert.ok(!/cocoapods/i.test(script), "the SPM-only project needs no CocoaPods");
  assert.ok(
    !/\bpod\s+(?:install|--version)\b/i.test(script) && !/command\s+-v\s+pod\b/i.test(script),
    "mac-build.sh must not gate on the `pod` binary",
  );
  assert.ok(
    !/8\.5\.\d/.test(script),
    "the retired 8.5.x exact-pin conflict story must not remain in mac-build.sh",
  );
  assert.match(
    script,
    /from: "8\.0\.0"/,
    "must state the plugin range that admits the installed runtime",
  );
  const locked = JSON.parse(read("package-lock.json")).packages["node_modules/@capacitor/ios"]
    .version;
  assert.ok(locked, "the lock must resolve @capacitor/ios");
  assert.ok(
    script.includes(locked),
    `mac-build.sh must name the installed @capacitor/ios ${locked}`,
  );
  assert.match(
    script,
    /does NOT re-pin|does not re-pin/i,
    "must say the manifests are not rewritten",
  );

  // SPM-only is a fact about the project, not a preference.
  assert.ok(
    !fs.existsSync(path.join(ROOT, "ios", "App", "Podfile")),
    "there must be no Podfile: the iOS project is Swift Package Manager only",
  );
  assert.ok(
    !fs.existsSync(path.join(ROOT, "ios", "App", "App.xcworkspace")),
    "there must be no CocoaPods workspace",
  );
  assert.match(
    read("MAC_INSTRUCTIONS.txt"),
    /Swift Package Manager only/i,
    "the operator guide must state the SPM-only contract",
  );

  // The iOS workflow guard's header carried the same false claim.
  const iosGuard = read("scripts/validate-ios-workflow.test.cjs");
  assert.ok(
    !/8\.5\.\d/.test(iosGuard),
    "scripts/validate-ios-workflow.test.cjs still claims an 8.5.x SPM conflict",
  );
  assert.match(iosGuard, /from: "8\.0\.0"/, "the guard header must state the real range truth");
});

// ---------------------------------------------------------------------------
// W8-R2-F6: the committed public/legal/*.html pages are served by hosting but
// were never staleness-checked — the build's `prebuild` regenerates them before
// any test runs, so a drifted page could ship unnoticed. `--check` renders in
// memory, byte-compares the committed files, writes nothing, and exits 1.
// ---------------------------------------------------------------------------

test("the committed legal HTML is staleness-checked before the build regenerates it", () => {
  const generator = read("scripts/render-legal-html.ts");
  assert.match(generator, /--check/, "the generator must document and accept --check");
  const checkStart = generator.indexOf("export function checkLegalHtml");
  assert.ok(checkStart !== -1, "checkLegalHtml must exist");
  const checkBody = generator.slice(checkStart, generator.indexOf("if (process.argv[1]"));
  assert.ok(
    !/rmSync|writeFileSync|mkdirSync/.test(checkBody),
    "check mode must never create, rewrite or delete a committed page",
  );
  assert.match(checkBody, /readFileSync/, "check mode must compare against the committed bytes");
  assert.match(
    generator,
    /problems\.length > 0[\s\S]{0,600}process\.exit\(1\)/,
    "drift must exit non-zero",
  );
  assert.match(
    generator,
    /export function renderLegalHtml\(\): RenderedLegalPage\[\]/,
    "the writer and the checker must share one in-memory renderer",
  );

  const ci = read(".github/workflows/ci.yml");
  const checkAt = ci.indexOf("npx tsx scripts/render-legal-html.ts --check");
  const buildAt = ci.indexOf("npm run build -- --mode staging");
  assert.ok(checkAt !== -1, "ci.yml must run the read-only legal check");
  assert.ok(buildAt !== -1, "ci.yml must still build");
  assert.ok(
    checkAt < buildAt,
    "the legal check must run BEFORE the build: prebuild regenerates the pages and would hide drift",
  );

  for (const workflow of ["android-build.yml", "ios-distribution.yml"]) {
    assert.ok(
      read(`.github/workflows/${workflow}`).includes(
        "npx tsx scripts/render-legal-html.ts --check",
      ),
      `${workflow}'s release gate must run the same check before signing`,
    );
  }
});

// ---------------------------------------------------------------------------
// W8-R2-F8: `crosscode.exe` (a 9-byte "Not Found" response saved as a binary)
// and a 1.3 MB agent screenshot were tracked at the repository root. Both are
// deleted and ignored, anchored so a real nested asset of the same name stays
// committable — the junk pattern is the allowlist, not a blanket ban on assets.
// ---------------------------------------------------------------------------

test("repo-root tooling junk stays deleted and ignored", () => {
  const ignore = read(".gitignore");
  assert.ok(!fs.existsSync(path.join(ROOT, "crosscode.exe")), "crosscode.exe must stay deleted");
  const ignoreLines = ignore.split(/\r?\n/);
  for (const name of ["/crosscode.exe", "/screenshot_*.png"]) {
    const bare = name.replace(/^\//, "");
    // Anchored: the rooted form is present, the unrooted glob is not, so a real
    // nested asset of the same name stays committable.
    assert.ok(ignoreLines.includes(name), `${name} must be ignored at the repository root`);
    assert.ok(!ignoreLines.includes(bare), `${name} must be rooted, not a repository-wide pattern`);
  }
  assert.ok(
    !fs.existsSync(path.join(ROOT, "screenshot_4_customizer.png")),
    "the stray customizer screenshot must stay deleted",
  );

  // git is the only honest oracle for "tracked" and "untracked". A file that is
  // still listed in the index but absent from the worktree is a PENDING
  // deletion (this worker cannot commit); what must never happen is junk that
  // exists on disk, is untracked, or would survive the commit.
  const JUNK = /^(?:crosscode\.exe|screenshot_[^/]*\.png)$/;
  const tracked = spawnSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" });
  if (tracked.status === 0) {
    const files = tracked.stdout.split("\0").filter(Boolean);
    assert.ok(files.length > 100, `only ${files.length} tracked files — the scan is vacuous`);
    const stillOnDisk = files.filter(
      (file) => JUNK.test(file) && fs.existsSync(path.join(ROOT, file)),
    );
    assert.deepStrictEqual(
      stillOnDisk,
      [],
      "root tooling junk must not exist in the working tree (deleted-but-tracked entries are the pending cleanup)",
    );
  }
  const status = spawnSync("git", ["status", "--porcelain", "--untracked-files=all"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  if (status.status === 0) {
    const rows = status.stdout.split(/\r?\n/).filter(Boolean);
    const untracked = rows
      .filter((line) => line.startsWith("?? "))
      .map((line) => line.slice(3).replace(/^"(.*)"$/, "$1"));
    assert.deepStrictEqual(
      untracked.filter((file) => JUNK.test(file)),
      [],
      "root tooling junk must not linger untracked",
    );
    // Junk that is deleted in the worktree shows as ` D`/`D ` and is fine; a
    // tracked junk entry that is neither deleted nor ignored would fail above.
    const resurrected = rows.filter((line) => /^ M|^M /.test(line) && JUNK.test(line.slice(3)));
    assert.deepStrictEqual(resurrected, [], "tracked junk must not be modified back into the tree");
  }
});

// ---------------------------------------------------------------------------
// W8-R2-F10: the bridge WebView enables gesture-less `window.open`
// (`setJavaScriptCanOpenWindowsAutomatically(true)`), which is security
// relevant: a compromised page could spawn popups without a tap. It IS
// required — Razorpay's checkout.js opens the bank / 3-D Secure window from an
// async callback after the payment-method POST, where no gesture remains — so
// the decision is kept and pinned: both flag sites must sit under a comment
// that states the reason AND the compensating navigation limits must remain.
// ---------------------------------------------------------------------------

const WINDOW_FLAG = "setJavaScriptCanOpenWindowsAutomatically(true)";

/** `{line, index}` for every occurrence of the window.open WebSettings flag. */
function windowFlagSites(java) {
  return java
    .split(/\r?\n/)
    .map((line, index) => ({ line, index }))
    .filter(({ line }) => line.includes(WINDOW_FLAG));
}

/**
 * True only when every flag site is justified: the 12 lines above it name the
 * Razorpay/bank popup need and the gesture or async reason. Presence alone of
 * the flag is not the contract — the reason is.
 */
function windowFlagsJustified(java) {
  const sites = windowFlagSites(java);
  if (sites.length !== 2) return false;
  return sites.every(({ index }) => {
    const above = java
      .split(/\r?\n/)
      .slice(Math.max(0, index - 12), index)
      .join("\n");
    return /razorpay|bank|issuer/i.test(above) && /window\.open|gesture|async/i.test(above);
  });
}

test("gesture-less popup windows stay enabled only with a stated reason and limits", () => {
  const java = read("android/app/src/main/java/com/burgonomics/MainActivity.java");
  assert.equal(
    windowFlagSites(java).length,
    2,
    "exactly two sites may enable automatic windows: the bridge document and the popup it opens",
  );
  assert.ok(
    windowFlagsJustified(java),
    "each setJavaScriptCanOpenWindowsAutomatically(true) needs a comment naming Razorpay/bank and the gesture/async reason",
  );

  // Compensating limits that bound what an automatic window can reach.
  assert.match(
    java,
    /public boolean onCreateWindow\(/,
    "popups must be routed through onCreateWindow",
  );
  assert.match(
    java,
    /return openPopup\(view, resultMsg, view == getBridge\(\)\.getWebView\(\)\);/,
    "onCreateWindow must use openPopup and only the app bridge may expose the print bridge",
  );
  assert.match(
    java,
    /return openPopup\(view, resultMsg, false\);/,
    "nested popups must not expose the print bridge",
  );
  assert.match(
    java,
    /if \("http"\.equals\(scheme\)\)[\s\S]{0,2000}?return true;/,
    "http: navigations must leave the app and be consumed",
  );
  assert.match(
    java,
    /if \("http"\.equals\(scheme\)\)[\s\S]{0,2000}?openExternally\(url\)/,
    "http: navigations must be handed to the OS",
  );
  assert.match(
    java,
    /static boolean shouldDetachPrintBridge\(String scheme\)[\s\S]{0,400}"http"\.equals\(scheme\)[\s\S]{0,200}"file"\.equals\(scheme\)/,
    "network and local-file documents must lose the print bridge",
  );
  assert.equal(
    (java.match(/@JavascriptInterface/g) ?? []).length,
    1,
    "the popup may expose exactly one JS bridge method",
  );

  // Non-vacuity: the same flags with no justification must be rejected.
  const decoy = [
    "WebSettings settings = webView.getSettings();",
    "settings.setSupportMultipleWindows(true);",
    "settings.setJavaScriptCanOpenWindowsAutomatically(true);",
    "WebSettings popupSettings = popup.getSettings();",
    "popupSettings.setJavaScriptCanOpenWindowsAutomatically(true);",
  ].join("\n");
  assert.equal(windowFlagSites(decoy).length, 2, "the decoy must contain both flag sites");
  assert.equal(windowFlagsJustified(decoy), false, "an unjustified flag site must fail the guard");
});

// ===========================================================================
// WAVE 9 (2026-12-18) — path, sitemap and boot-budget-prose guards.
// ===========================================================================

// ---------------------------------------------------------------------------
// W9-R2-F4: tsconfig.json declared `@burgonomics/shared/*` ->
// `../../shared/src/*`, a path alias that escapes this repository and that no
// module imports. In a standalone clone it resolves to nothing, and a stale
// compiler alias is worse than absent: it typechecks a file that will never be
// bundled. The alias is deleted; this guard keeps every remaining paths entry
// inside the checkout and keeps the escaped one from coming back.
// ---------------------------------------------------------------------------

test("tsconfig path aliases never escape the repository", () => {
  // tsconfig is JSONC: drop whole comment lines only (a block-comment strip
  // would eat the `/**/` inside the glob "src/**/*.ts").
  const config = JSON.parse(
    read("tsconfig.json")
      .split("\n")
      .filter((line) => !/^\s*(?:\/\/|\/\*|\*)/.test(line))
      .join("\n"),
  );
  const paths = config.compilerOptions?.paths ?? {};
  assert.ok(Object.keys(paths).length >= 1, "the @/* alias must survive — the app imports it");
  assert.ok(
    !("@burgonomics/shared/*" in paths),
    "@burgonomics/shared/* pointed at ../../shared/src/* — a path outside this clone that nothing imports",
  );
  for (const [alias, targets] of Object.entries(paths)) {
    assert.ok(
      Array.isArray(targets) && targets.length > 0,
      `${alias} must map to at least one path`,
    );
    for (const target of targets) {
      assert.ok(
        !/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(String(target)) && !/^[A-Za-z]:/.test(String(target)),
        `${alias} -> ${target} escapes the repository root: a standalone clone cannot resolve it`,
      );
    }
  }
});

// ---------------------------------------------------------------------------
// W9-R2-F5: public/sitemap.xml listed /menu, /offers, /stores and /support.
// The app is one static shell: hosting answers each of those paths with the same
// index.html, whose canonical is https://burgonomics.web.app/, so the sitemap
// advertised four duplicates of one page. A <loc> is now valid only when the
// deploy serves a document of its own — the root shell, or a page committed
// under public/.
// ---------------------------------------------------------------------------

test("sitemap.xml lists only documents hosting serves, never client routes", () => {
  const sitemap = read("public/sitemap.xml");
  const locations = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => new URL(match[1]));
  assert.ok(locations.length >= 2, `only ${locations.length} sitemap URLs — the scan is vacuous`);

  const paths = locations.map((url) => url.pathname);
  for (const url of locations) {
    assert.equal(url.protocol, "https:", `${url.href} must be https`);
    assert.equal(
      url.hostname,
      "burgonomics.web.app",
      `${url.href} must name the deployed hosting origin`,
    );
  }

  // The shell is listed once, first, and it is the canonical the document declares.
  assert.deepEqual(
    paths.filter((pathname) => pathname === "/"),
    ["/"],
    "the SPA shell belongs in the sitemap exactly once",
  );
  assert.equal(paths[0], "/", "the root shell must be the first sitemap entry");
  const canonical = /<link\b[^>]*rel="canonical"[^>]*href="([^"]+)"/.exec(read("index.html"))?.[1];
  assert.equal(
    new URL(canonical).href,
    locations[0].href,
    "the sitemap root entry must equal the canonical index.html declares",
  );

  for (const pathname of paths) {
    const document =
      pathname === "/"
        ? path.join(ROOT, "index.html")
        : path.join(ROOT, "public", pathname.replace(/^\//, ""), "index.html");
    assert.ok(
      fs.existsSync(document),
      `${pathname} has no document of its own (${path.relative(ROOT, document)} is missing); ` +
        "only the root shell and pre-rendered public/ pages may be listed",
    );
  }

  // The client routes that were removed must not come back as sitemap entries.
  for (const route of ["/menu", "/offers", "/stores", "/support"]) {
    assert.ok(
      !paths.includes(route),
      `${route} is a client route whose shell canonicalises to /; it must not be in the sitemap`,
    );
  }

  // Coverage: every committed legal document is listed, so a new page cannot
  // ship invisible to search engines (and delete-account cannot be dropped).
  const legalRoot = path.join(ROOT, "public", "legal");
  const legalPages = fs
    .readdirSync(legalRoot, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() && fs.existsSync(path.join(legalRoot, entry.name, "index.html")),
    )
    .map((entry) => `/legal/${entry.name}/`)
    .sort();
  assert.ok(legalPages.length >= 5, `only ${legalPages.length} legal pages found`);
  assert.deepEqual(
    [...paths].sort(),
    ["/", "/legal/", ...legalPages].sort(),
    "the sitemap must list the shell plus every committed legal document, and nothing else",
  );
  assert.match(
    read("public/robots.txt"),
    /^Sitemap: https:\/\/burgonomics\.web\.app\/sitemap\.xml$/m,
    "robots.txt must point crawl at the same sitemap",
  );
});

// ---------------------------------------------------------------------------
// W9-R2-F6: the boot-budget narrative said "41-chunk boot closure over the same
// 39 stable names" while its own measurement paragraph said 42 chunks, and the
// committed baseline is an EARLIER snapshot: 39 stable names summing to 41
// chunks (index.esm x3), with the current build measuring 42 chunks over 40
// names because `pricingEngine` is newer than the snapshot. Prose that
// contradicts the JSON is how an operator "fixes" a value that was never wrong.
// ---------------------------------------------------------------------------

test("the boot-budget narrative agrees with the committed baseline shape", () => {
  const script = read("scripts/check-boot-budget.mjs");
  // Comment lines are re-wrapped at 80 columns, so assertions read the prose
  // with the leading ` * ` decoration and the line breaks flattened away.
  const prose = script.replace(/^\s*\*\s?/gm, "").replace(/\s+/g, " ");
  const baseline = JSON.parse(read("scripts/boot-budget-baseline.json"));
  const entries = Object.entries(baseline.chunks);
  const names = entries.length;
  const chunkSum = entries.reduce((total, [, entry]) => total + entry.chunkCount, 0);

  assert.ok(
    names > 0 && chunkSum >= names,
    `the baseline must describe its groups (${names} names, ${chunkSum} chunks)`,
  );
  // The doc's baseline sentence must quote the file it describes.
  assert.ok(
    prose.includes(`${names} stable names`),
    `the narrative must name the baseline's ${names} stable names`,
  );
  assert.ok(
    prose.includes(`sum to ${chunkSum} chunks`),
    `the narrative must state that those names sum to ${chunkSum} chunks`,
  );
  // The stale single-closure claim is gone, and the measured size is stated.
  assert.ok(
    !/41-chunk boot closure/.test(prose),
    "the narrative must not call the old closure 41 chunks",
  );
  assert.match(
    prose,
    new RegExp(`${chunkSum} chunks over (?:the same )?${names} stable names`),
    `the narrative must distinguish the current measurement (${chunkSum} chunks / ${names} names)`,
  );
  assert.ok(
    prose.includes("pricingEngine"),
    "the narrative must name the long-standing baseline group it re-measures",
  );
  // W10-R2-F1: after f7e6d3d regenerated the baseline from the same `dist`
  // build, the old "baseline is an earlier snapshot, ~400 B lower" paragraph
  // became the contradiction. The refreshed file's sum IS the measured `dist`
  // total, so the prose must not keep claiming otherwise, and the total it
  // quotes must equal the committed JSON (prose that drifts from the file is
  // how an operator "fixes" a value that was never wrong).
  const baselineSum = entries.reduce((total, [, entry]) => total + entry.gzipBytes, 0);
  assert.ok(
    !/sum is ~400 B lower|same 39 stable names|earlier (?:per-chunk )?ceiling\s*snapshot/.test(
      prose,
    ),
    "the narrative must not describe the refreshed baseline as an earlier, lower snapshot",
  );
  const stated = /([\d,]+) B gzip in `dist`/.exec(prose)?.[1];
  assert.ok(stated, "the narrative must state the measured `dist` gzip total");
  assert.equal(
    Number(stated.replace(/,/g, "")),
    baselineSum,
    `the stated \`dist\` total (${stated} B) must equal the sum of ${names} baseline entries ` +
      `(${baselineSum} B): the baseline was regenerated from that build`,
  );

  // W22-R2-F01: the Wave 21 delta list is prose an operator trusts, and it
  // listed only a subset of the changed groups (-11 B instead of -15 B). The
  // Wave 20 total and the net change are quoted in the same paragraph, so the
  // list's sum is checked against them (and against the committed baseline)
  // instead of trusted.
  const previousWave = Number(/Wave (\d+) measurements \(/.exec(prose)?.[1]);
  assert.ok(previousWave > 0, "the narrative must name the previous wave it diffs from");
  const wavePrevTotal = Number(
    new RegExp(`Wave ${previousWave} measurements \\(([\\d,]+) B dist`)
      .exec(prose)?.[1]
      ?.replace(/,/g, ""),
  );
  assert.ok(wavePrevTotal > 0, "the narrative must quote the previous wave's `dist` total");
  const currentWaveMatch = /after the Wave (\d+) customer-app/.exec(prose);
  const currentWave = Number(currentWaveMatch?.[1]);
  assert.ok(currentWave > previousWave, "the narrative must name the current wave it measures");
  const deltaBlock = new RegExp(`Wave ${currentWave} customer-app deltas \\(([^)]*)\\)`).exec(
    prose,
  )?.[1];
  assert.ok(deltaBlock, `the narrative must list the reviewed Wave ${currentWave} deltas`);
  const deltas = [...deltaBlock.matchAll(/([A-Za-z0-9@._-]+) ([+-]\d+)/g)].map(
    ([, name, delta]) => ({ name, delta: Number(delta) }),
  );
  assert.ok(
    deltas.length >= 10,
    `only ${deltas.length} delta entries parsed — the scan is vacuous`,
  );
  assert.equal(
    new Set(deltas.map(({ name }) => name)).size,
    deltas.length,
    "a chunk may appear only once in the delta list",
  );
  // W25-R2-F04: the sum check alone accepted a renamed entry ("boott -29" is
  // arithmetically identical to "boot -29"), so every listed name must be a
  // live baseline key -- a group that departed the baseline has to be handled
  // explicitly here, never silently summed -- and a listed delta must be
  // nonzero.
  const deltaProblems = (list, chunks) =>
    list.flatMap(({ name, delta }) => {
      const present = Object.hasOwn(chunks, name);
      // A group that LEFT the boot closure has no baseline entry any more, but
      // its removal still moved the total: the list must name it as a departure
      // (the prose says "<name> ... left the boot closure") instead of summing
      // a phantom entry. An unrelated missing name is still a problem.
      if (!present && !new RegExp(`${name} .*left the boot closure`).test(prose))
        return [`${name}: listed but absent from the committed baseline`];
      if (delta === 0) return [`${name}: listed with a zero delta`];
      return [];
    });
  assert.deepEqual(deltaProblems(deltas, baseline.chunks), []);
  // Negative fixtures: the typo and the no-op entry the guard exists to catch.
  assert.deepEqual(deltaProblems([{ name: "boott", delta: -29 }], baseline.chunks), [
    "boott: listed but absent from the committed baseline",
  ]);
  assert.deepEqual(deltaProblems([{ name: "boot", delta: 0 }], baseline.chunks), [
    "boot: listed with a zero delta",
  ]);
  const deltaSum = deltas.reduce((total, { delta }) => total + delta, 0);
  assert.equal(
    deltaSum,
    baselineSum - wavePrevTotal,
    `the listed deltas sum to ${deltaSum}, but the baseline moved ${baselineSum - wavePrevTotal} B ` +
      `(${wavePrevTotal} -> ${baselineSum}): every changed group must be listed with its real delta`,
  );
  const claimedNet = Number(/changed by ([+-]?[\d,]+) B dist/.exec(prose)?.[1]?.replace(/,/g, ""));
  assert.equal(deltaSum, claimedNet, "the listed deltas must sum to the quoted net `dist` change");

  // W19-R2-F1: the narrative also quotes individual entries inline, like
  // `pricingEngine` (1,334 B in the committed baseline). One of those numbers
  // went stale when the baseline was refreshed, so every quote is now resolved
  // against the JSON instead of trusted as prose.
  const quotedBaselineProblems = (text, chunks) => {
    const problems = [];
    for (const match of text.matchAll(
      /`([A-Za-z0-9@._-]+)` \(([\d,]+) B in the committed baseline/g,
    )) {
      const name = match[1];
      const quoted = Number(match[2].replace(/,/g, ""));
      const entry = chunks[name];
      if (entry === undefined) problems.push(`${name}: quoted but absent from the baseline`);
      else if (entry.gzipBytes !== quoted)
        problems.push(`${name}: narrative says ${quoted} B, baseline says ${entry.gzipBytes} B`);
    }
    return problems;
  };
  const quoted = [
    ...prose.matchAll(/`([A-Za-z0-9@._-]+)` \(([\d,]+) B in the committed baseline/g),
  ];
  assert.ok(quoted.length > 0, "the narrative must quote at least one baseline entry inline");
  assert.deepEqual(
    quotedBaselineProblems(prose, baseline.chunks),
    [],
    "every inline `name (N B in the committed baseline)` quote must equal its baseline entry",
  );
  // Positive fixture: a matching quote is accepted...
  const fixtureChunks = { fixtureChunk: { gzipBytes: 4200, chunkCount: 1 } };
  assert.deepEqual(
    quotedBaselineProblems("`fixtureChunk` (4,200 B in the committed baseline)", fixtureChunks),
    [],
    "the inline-quote check must accept a quote that matches its baseline entry",
  );
  // ...and a stale one is rejected (the shape of the Wave 19 finding).
  assert.deepEqual(
    quotedBaselineProblems("`fixtureChunk` (4,100 B in the committed baseline)", fixtureChunks),
    ["fixtureChunk: narrative says 4100 B, baseline says 4200 B"],
    "the inline-quote check must reject a stale number, not just exist",
  );
  // W25-R2-F04: the Wave 22 `orderStatusEngine` group is quoted inline too, so
  // it must stay quoted (non-vacuity) and a one-byte drift must be rejected.
  assert.ok(
    /`orderStatusEngine` \([\d,]+ B in the committed baseline\)/.test(prose),
    "the Wave 22 orderStatusEngine group must stay quoted inline so it stays guarded",
  );
  assert.deepEqual(
    quotedBaselineProblems("`orderStatusEngine` (438 B in the committed baseline)", {
      orderStatusEngine: { gzipBytes: 437, chunkCount: 1 },
    }),
    ["orderStatusEngine: narrative says 438 B, baseline says 437 B"],
    "the inline-quote check must cover the orderStatusEngine quote",
  );
  // The budget itself is a separate decision: Wave 9 updated it to 458,000 B
  // with a fresh measurement in the comment, Wave 16 raised the pin to
  // 459,000 B for the OTP-cache sanitization security fix, and the 2026-12-23
  // ninth-wave calibration raised it to 460,500 B (measured 460,040 B staging
  // mobile locally / 459,011-459,021 B on CI runners) for the customer payment
  // resume/recovery + paid-basket guard work, and the later 2026-12-23
  // calibration moved it to 462,000 B (measured 460,560 B on the CI runner /
  // 461,623 B in a local staging build) for the checkout identity pin, the
  // owner-attributed cart erasure leaf and the support/offline honesty fixes.
  // The guard pins the current value so an accidental change still requires an
  // explicit edit here.
  assert.match(
    script,
    /BOOT_GZIP_BUDGET_BYTES = 462_000;/,
    "the 462,000 B budget must not drift silently (2026-12-23 later calibration)",
  );

  // W24-R2-F03: the per-chunk rationale quoted the total's "~10% headroom"
  // while the budget is only a few hundred bytes above the measured total
  // (~0.1%): a percentage that contradicts budget - measured is worse than no
  // percentage. Any `N% headroom` claim must match the current arithmetic.
  const budget = Number(/BOOT_GZIP_BUDGET_BYTES = ([\d_]+);/.exec(script)?.[1]?.replace(/_/g, ""));
  assert.ok(
    budget > baselineSum,
    `the budget (${budget} B) must exceed the ${baselineSum} B total`,
  );
  const headroomPercent = ((budget - baselineSum) / baselineSum) * 100;
  const headroomClaimProblems = (text, actualPercent) =>
    [...text.matchAll(/~?([\d.]+)%\s+headroom/g)]
      .map(([, claimed]) => Number(claimed))
      .filter((claimed) => Math.abs(claimed - actualPercent) > 0.05)
      .map(
        (claimed) => `narrative claims ${claimed}% headroom, measured ${actualPercent.toFixed(2)}%`,
      );
  assert.deepEqual(
    headroomClaimProblems(prose, headroomPercent),
    [],
    "a headroom percentage in the narrative must equal (budget - measured total) / measured total",
  );
  // Non-vacuity: the stale ~10% claim is rejected, a truthful ~0.1% is
  // accepted, and prose with no percentage passes.
  assert.deepEqual(headroomClaimProblems("under the total's ~10% headroom", headroomPercent), [
    `narrative claims 10% headroom, measured ${headroomPercent.toFixed(2)}%`,
  ]);
  assert.deepEqual(
    headroomClaimProblems(
      `under the total's ~${headroomPercent.toFixed(1)}% headroom`,
      headroomPercent,
    ),
    [],
  );
  assert.deepEqual(headroomClaimProblems("under whatever headroom remains", headroomPercent), []);

  // W30-W32: the narrative also quotes the remaining headroom in BYTES for BOTH
  // artifacts ("leaving 390 B / 391 B of headroom under the 459,000 B
  // ceiling"). The percentage guard above cannot see that pair, so a stale
  // number could survive a baseline refresh unnoticed. Resolve it against the
  // stated mobile total instead of trusting it. The non-vacuity fixture below
  // deliberately reuses the PREVIOUS wave's pair (Wave 31: 393 B / 379 B),
  // which must be rejected against the current baseline/mobile arithmetic.
  const mobileStated = Number(
    /([\d,]+) B gzip in `dist\/mobile`/.exec(prose)?.[1]?.replace(/,/g, ""),
  );
  assert.ok(mobileStated > 0, "the narrative must state the measured `dist/mobile` gzip total");
  const headroomByteProblems = (text, distTotal, mobileTotal, budgetBytes) => {
    const pair = /([\d,]+) B \/ ([\d,]+) B of headroom/.exec(text);
    if (!pair) return ["no `dist / dist/mobile` headroom pair"];
    const [distClaim, mobileClaim] = [pair[1], pair[2]].map((value) =>
      Number(value.replace(/,/g, "")),
    );
    const expected = [budgetBytes - distTotal, budgetBytes - mobileTotal];
    return [
      ...(distClaim === expected[0]
        ? []
        : [`dist headroom: narrative says ${distClaim} B, arithmetic ${expected[0]} B`]),
      ...(mobileClaim === expected[1]
        ? []
        : [`mobile headroom: narrative says ${mobileClaim} B, arithmetic ${expected[1]} B`]),
    ];
  };
  assert.deepEqual(headroomByteProblems(prose, baselineSum, mobileStated, budget), []);
  // Non-vacuity: the previous wave's stale pair is rejected while a truthful
  // pair passes.
  assert.deepEqual(
    headroomByteProblems("leaving 393 B / 379 B of headroom", baselineSum, mobileStated, budget),
    [
      `dist headroom: narrative says 393 B, arithmetic ${budget - baselineSum} B`,
      `mobile headroom: narrative says 379 B, arithmetic ${budget - mobileStated} B`,
    ],
  );
  assert.deepEqual(
    headroomByteProblems(
      `leaving ${budget - baselineSum} B / ${budget - mobileStated} B of headroom`,
      baselineSum,
      mobileStated,
      budget,
    ),
    [],
  );
});

// ===========================================================================
// WAVE 10 (2026-12-18) — CI permissions, release-cert/assetlinks alignment,
// firebase config truthfulness and PowerShell-safe operator gates.
// ===========================================================================

/** Parse a repository YAML file with an installed parser (never installs one). */
function parseWorkflow(relative) {
  let parser;
  try {
    parser = require("yaml");
  } catch {
    parser = require("js-yaml");
  }
  // `yaml` exposes parse(); `js-yaml` exposes load().
  const parse = typeof parser.parse === "function" ? parser.parse : parser.load;
  return parse(read(relative).replace(/\r\n?/g, "\n"));
}

/** The run: text of a workflow step, or "" when it has none. */
function stepRunText(step) {
  const run = step && step.run;
  return typeof run === "string" ? run : "";
}

// ---------------------------------------------------------------------------
// W10-R2-F2: gitleaks-action v2 enumerates the pull request through the REST
// API on `pull_request`, but the workflow-level `contents: read` leaves every
// unnamed scope at `none`. The PR secret scan therefore failed before scanning.
// The job needs `pull-requests: read` — and only that: no job may acquire a
// write scope to get there.
// ---------------------------------------------------------------------------

test("ci.yml keeps least privilege and grants gitleaks the PR read it needs", () => {
  const workflow = parseWorkflow(".github/workflows/ci.yml");
  const workflowPermissions =
    workflow.permissions && typeof workflow.permissions === "object" ? workflow.permissions : {};
  assert.equal(workflowPermissions.contents, "read", "the workflow default stays contents: read");
  for (const [scope, value] of Object.entries(workflowPermissions)) {
    assert.ok(!String(value).includes("write"), `workflow scope ${scope} must not be write`);
  }

  const job = workflow.jobs && workflow.jobs["secret-scan"];
  assert.ok(job, "ci.yml must keep the secret-scan job");
  const permissions = job.permissions && typeof job.permissions === "object" ? job.permissions : {};
  assert.equal(
    permissions.contents,
    "read",
    "the secret-scan job must state contents: read explicitly, not rely on an unstated default",
  );
  assert.equal(
    permissions["pull-requests"],
    "read",
    "gitleaks-action reads the PR through the REST API: without pull-requests: read the PR " +
      "secret scan fails before it scans (W10-R2-F2)",
  );
  for (const [scope, value] of Object.entries(permissions)) {
    assert.ok(
      !String(value).includes("write"),
      `secret-scan scope ${scope} must stay read-only: the scanner never writes to the repo`,
    );
  }

  // The scanner must still receive the token, and every other job must inherit
  // the workflow-level read-only set instead of widening its own.
  const gitleaks = (job.steps || []).find((step) =>
    String(step.uses || "").startsWith("gitleaks/gitleaks-action@"),
  );
  assert.ok(gitleaks, "the gitleaks action step must survive");
  assert.match(
    String((gitleaks.env || {}).GITHUB_TOKEN || ""),
    /secrets\.GITHUB_TOKEN/,
    "the scanner still needs GITHUB_TOKEN",
  );
  for (const [name, other] of Object.entries(workflow.jobs)) {
    if (name === "secret-scan") continue;
    assert.equal(
      other.permissions,
      undefined,
      `${name} must inherit the workflow-level read-only permissions, not declare its own`,
    );
  }
});

// ---------------------------------------------------------------------------
// W10-R2-F3: the release lane must compare the committed assetlinks.json
// customer fingerprint with the certificate it signs with. The generator's
// cross-check is unit-tested in scripts/generate-assetlinks.test.mjs; this pins
// the wiring: the step exists, receives the secret through env:, runs with
// --require-release-cert, and sits before the keystore is decoded.
// ---------------------------------------------------------------------------

test("android release lane fails closed when assetlinks disagrees with RELEASE_CERT_SHA256", () => {
  const workflow = parseWorkflow(".github/workflows/android-build.yml");
  const job = workflow.jobs && workflow.jobs["build-android"];
  assert.ok(job, "android-build.yml must keep the build-android job");
  const steps = Array.isArray(job.steps) ? job.steps : [];
  const index = steps.findIndex((step) =>
    stepRunText(step).includes("scripts/generate-assetlinks.mjs"),
  );
  assert.ok(index !== -1, "the release lane must run scripts/generate-assetlinks.mjs");
  const step = steps[index];
  assert.match(
    stepRunText(step),
    /--check\b/,
    "the release lane verifies the committed file, it does not rewrite it",
  );
  assert.match(
    stepRunText(step),
    /--require-release-cert\b/,
    "an absent pin must fail the release lane, not silently skip the cross-check",
  );
  assert.equal(
    (step.env || {}).RELEASE_CERT_SHA256,
    "${{ secrets.RELEASE_CERT_SHA256 }}",
    "the pin must reach the cross-check through env:, never interpolated into run:",
  );
  assert.equal(
    (step.env || {}).PLAY_APP_SIGNING_NOT_ENROLLED,
    "${{ vars.PLAY_APP_SIGNING_NOT_ENROLLED }}",
    "the release lane must receive the explicit Play App Signing not-enrolled confirmation",
  );
  assert.ok(!stepRunText(step).includes("${{"), "no GitHub expression may reach the shell");

  const decodeIndex = steps.findIndex((candidate) => stepRunText(candidate).includes("base64 -d"));
  assert.ok(decodeIndex !== -1, "the keystore decode step must survive");
  assert.ok(
    index < decodeIndex,
    "the assetlinks cross-check must run before signing material is decoded",
  );
});

// ---------------------------------------------------------------------------
// W10-R2-F5: firebase.json claimed it "intentionally has no deploy targets"
// while carrying a firestore rules entry, and .firebaserc silently defaulted to
// the STAGING project (burgonomics-7faa8). Read together, that is a deploy
// footgun: `firebase deploy` from this directory aimed at staging. The file is
// now labelled as the local emulator config it is, and no default project is
// bound, so a deploy must name its target explicitly (cross-repo rule).
// ---------------------------------------------------------------------------

test("customer firebase config is emulator-only and binds no default project", () => {
  const config = JSON.parse(read("firebase.json"));
  for (const target of [
    "hosting",
    "functions",
    "storage",
    "database",
    "remoteconfig",
    "extensions",
  ]) {
    assert.ok(
      !Object.prototype.hasOwnProperty.call(config, target),
      `firebase.json must not declare a ${target} deploy target: it is the local emulator config`,
    );
  }
  assert.equal(
    config.firestore.rules,
    "firestore.rules",
    "the emulator must keep loading this repo's rules mirror",
  );
  const claim = String(config["//"] || "");
  assert.match(claim, /EMULATOR/i, "the header must state what the file is for");
  assert.ok(
    !/intentionally has no deploy targets/i.test(claim),
    "the false claim must not come back: the file DOES carry a firestore entry",
  );

  const rc = JSON.parse(read(".firebaserc"));
  assert.deepEqual(
    rc.projects,
    {},
    "no default project may be bound here: a deploy from this directory must fail closed " +
      "instead of silently aiming at the staging project (W10-R2-F5)",
  );
  assert.ok(
    !/7faa8/.test(read(".firebaserc")),
    "the staging project id must not survive in .firebaserc",
  );

  // Every emulator invocation names its project explicitly, so removing the
  // default changes no working lane.
  assert.match(
    read("scripts/test-rules.mjs"),
    /"--project",/,
    "the local rules runner must pass --project explicitly",
  );
  assert.match(
    read(".github/workflows/ci.yml"),
    /--project burgonomics-test-rules/,
    "the CI rules job must pass --project explicitly",
  );
});

// ---------------------------------------------------------------------------
// W10-R2 proactive: the customer AGENTS.md gate was `npx tsc --noEmit && npm
// run build` — `&&` does not exist in Windows PowerShell 5.1, so the documented
// gate could not run here, and `npm run build` is a production build that
// fails closed without release env. One command per line, package-appropriate.
// ---------------------------------------------------------------------------

/**
 * Ordering problems in the AGENTS.md verification-gate command list.
 * CI runs the web `dist/` boot budget (`npm run test:budget`) immediately after
 * the staging web build, and the mobile lane pairs the mobile staging build
 * with its own budget check. Removal or reordering of any step must fail the
 * guard. Returns an array of human-readable problems (empty means valid).
 */
function gateOrderProblems(commands) {
  const order = [
    "npm run build -- --mode staging",
    "npm run test:budget",
    "npm run build:mobile:staging",
    "npm run test:budget:mobile",
  ];
  const problems = [];
  const positions = order.map((command) => commands.indexOf(command));
  for (let index = 0; index < order.length; index += 1) {
    if (positions[index] === -1) problems.push(`missing \`${order[index]}\``);
  }
  for (let index = 1; index < order.length; index += 1) {
    if (positions[index - 1] === -1 || positions[index] === -1) continue;
    if (!(positions[index - 1] < positions[index])) {
      problems.push(`\`${order[index]}\` must follow \`${order[index - 1]}\``);
    }
  }
  if (
    positions[0] !== -1 &&
    positions[1] !== -1 &&
    commands[positions[0] + 1] !== "npm run test:budget"
  ) {
    problems.push("`npm run test:budget` must directly follow the staging build");
  }
  return problems;
}

test("AGENTS.md verification gate is PowerShell-safe and package-appropriate", () => {
  const agents = read("AGENTS.md").replace(/\r\n?/g, "\n");
  const heading = agents.indexOf("Mandatory Verification Gate");
  assert.ok(heading !== -1, "AGENTS.md must keep the mandatory verification gate");
  const block = /```bash\n([\s\S]*?)```/.exec(agents.slice(heading));
  assert.ok(block, "the gate must be a bash code block");
  const commands = block[1]
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
  assert.ok(commands.length >= 5, `the gate must keep its lanes, saw ${commands.length} commands`);
  for (const command of commands) {
    assert.ok(
      !command.includes("&&"),
      `"${command}" chains with &&: this workspace is Windows PowerShell 5.1`,
    );
  }
  for (const expected of [
    "npx tsc -p tsconfig.json --noEmit",
    "npx tsc -p tsconfig.test.json --noEmit",
    "npm run lint",
    "npm test",
    'node --test "scripts/*.test.cjs" "scripts/*.test.mjs"',
    'node --test "tests/ci/*.workflow.test.mjs"',
    'python3 -m unittest discover -s scripts -p "test_*.py"',
    "npx tsx scripts/render-legal-html.ts --check",
    "npm run build -- --mode staging",
    "npm run test:budget",
    "npm run build:mobile:staging",
    "npm run test:budget:mobile",
  ]) {
    assert.ok(commands.includes(expected), `the gate must run \`${expected}\``);
  }

  const build = commands.indexOf("npm run build -- --mode staging");
  const budget = commands.indexOf("npm run test:budget");
  const mobileBuild = commands.indexOf("npm run build:mobile:staging");
  const mobileBudget = commands.indexOf("npm run test:budget:mobile");
  assert.ok(
    build < budget && budget < mobileBuild && mobileBuild < mobileBudget,
    "the gate must run the staging build, web boot budget, mobile staging build, " +
      "and mobile boot budget in that order",
  );
  assert.equal(
    commands[build + 1],
    "npm run test:budget",
    "the web dist/ boot budget must directly follow the staging build",
  );
  assert.deepStrictEqual(
    gateOrderProblems(commands),
    [],
    "AGENTS.md gate step order must match CI",
  );
});

test("AGENTS.md gate order guard rejects reordered or missing budget steps", () => {
  const valid = [
    "npm run build -- --mode staging",
    "npm run test:budget",
    "npm run build:mobile:staging",
    "npm run test:budget:mobile",
  ];
  assert.deepStrictEqual(gateOrderProblems(valid), []);
  assert.ok(
    gateOrderProblems([
      "npm run build -- --mode staging",
      "npm run build:mobile:staging",
      "npm run test:budget:mobile",
      "npm run test:budget",
    ]).length >= 2,
    "moving the web budget below the mobile block must be rejected",
  );
  assert.ok(
    gateOrderProblems([
      "npm run build -- --mode staging",
      "npm test",
      "npm run test:budget",
      "npm run build:mobile:staging",
      "npm run test:budget:mobile",
    ]).length >= 1,
    "a command interposed before the web budget must be rejected",
  );
  assert.ok(
    gateOrderProblems(valid.filter((command) => command !== "npm run test:budget")).length >= 1,
    "removing the web budget step must be rejected",
  );
});

// ===========================================================================
// WAVE 11 (2026-12-18) -- release-secret documentation and App Signing truth.
// ===========================================================================

// ---------------------------------------------------------------------------
// W11-R2-F1/F6: NATIVE-RELEASE.md is the operator inventory of native release
// secrets, but it omitted RELEASE_CERT_SHA256 (required by android-build.yml
// and verify-release-cert.sh) and the optional demo-lane staging secrets. A
// secret a workflow consumes but no document names is how an operator learns
// it after a failed release. The scan reads EVERY workflow, so a newly wired
// secret cannot stay undocumented.
// ---------------------------------------------------------------------------

/** Secret names referenced as `secrets.NAME` by one workflow file. */
function workflowSecretNames(relative) {
  return [
    ...new Set(
      [...read(relative).matchAll(/\bsecrets\.([A-Za-z_][A-Za-z0-9_]*)/g)].map((match) => match[1]),
    ),
  ];
}

/** Names from `names` that `doc` does not mention as whole words. */
function undocumentedSecrets(doc, names) {
  return [...names].filter((name) => !new RegExp(`\\b${name}\\b`).test(doc)).sort();
}

test("every secret a workflow consumes is documented in NATIVE-RELEASE.md", () => {
  const doc = read("NATIVE-RELEASE.md");
  const workflows = fs
    .readdirSync(path.join(ROOT, ".github/workflows"))
    .filter((name) => /\.ya?ml$/.test(name));
  assert.ok(workflows.length >= 5, `only ${workflows.length} workflows found -- scan is vacuous`);

  const referenced = new Map();
  for (const workflow of workflows) {
    for (const name of workflowSecretNames(`.github/workflows/${workflow}`)) {
      // GITHUB_TOKEN is minted per run by GitHub, not configured by the owner.
      if (name === "GITHUB_TOKEN") continue;
      if (!referenced.has(name)) referenced.set(name, []);
      referenced.get(name).push(workflow);
    }
  }
  // Non-vacuity: both release lanes and the optional demo lane are covered.
  for (const name of [
    "RELEASE_CERT_SHA256",
    "PLAY_APP_SIGNING_CERT_SHA256",
    "MOBILE_PRODUCTION_ENV",
    "MOBILE_STAGING_ENV",
    "STAGING_GOOGLE_SERVICE_INFO_PLIST_BASE64",
  ]) {
    assert.ok(referenced.has(name), `${name} must be referenced by a workflow`);
  }

  const undocumented = undocumentedSecrets(doc, referenced.keys());
  assert.deepStrictEqual(
    undocumented,
    [],
    "workflow secrets missing from NATIVE-RELEASE.md:\n  " +
      undocumented.map((name) => `${name} (${referenced.get(name).join(", ")})`).join("\n  "),
  );

  // Negative control: a name the document does not carry is reported.
  assert.deepStrictEqual(undocumentedSecrets(doc, ["RELEASE_CERT_SHA256", "MADE_UP_SECRET"]), [
    "MADE_UP_SECRET",
  ]);

  // The RELEASE_CERT_SHA256 entry must state the shape and the App Links rule,
  // not merely carry the name.
  assert.match(
    doc,
    /RELEASE_CERT_SHA256: 64-hex SHA-256/,
    "the doc must state the 64-hex shape the workflow preflight enforces",
  );
  assert.match(
    doc,
    /RELEASE_CERT_SHA256[\s\S]{0,600}assetlinks/,
    "the doc must state how the upload pin relates to assetlinks.json",
  );
  // Play App Signing is an owner decision the repo cannot know: the doc must
  // say who confirms it and that a distinct pin may govern App Links.
  assert.match(doc, /PLAY_APP_SIGNING_CERT_SHA256/, "the Play app-signing pin must be documented");
  assert.match(
    doc,
    /Play App Signing[\s\S]{0,2000}(?:owner|Play Console)/i,
    "the doc must say the owner confirms Play App Signing and supplies the pin",
  );
});

// ---------------------------------------------------------------------------
// W11-R2-F4: the popup kept setJavaScriptCanOpenWindowsAutomatically(true) and
// a comment claiming nested bank/OTP windows were supported, but its
// WebChromeClient had no onCreateWindow -- so the multiple-window flags created
// nothing. Both window hosts now route through the one openPopup policy.
// ---------------------------------------------------------------------------

test("nested popups are routed through the same openPopup policy", () => {
  const java = read("android/app/src/main/java/com/burgonomics/MainActivity.java");
  assert.equal(
    (java.match(/public boolean onCreateWindow\(/g) ?? []).length,
    2,
    "both the bridge document and the popup it opens must handle onCreateWindow",
  );
  assert.equal(
    (
      java.match(/return openPopup\(view, resultMsg, view == getBridge\(\)\.getWebView\(\)\);/g) ??
      []
    ).length,
    1,
    "the bridge WebView's onCreateWindow must route through openPopup as the bridge owner",
  );
  assert.equal(
    (java.match(/return openPopup\(view, resultMsg, false\);/g) ?? []).length,
    1,
    "the popup's nested onCreateWindow must route through openPopup without the print bridge",
  );
  assert.equal(
    (java.match(/return openPopup\(view, resultMsg[^;]*\);/g) ?? []).length,
    2,
    "every onCreateWindow must route through openPopup, never create an unguarded window",
  );

  // The nested route lives in the popup's own WebChromeClient, not only in the
  // bridge one: that is exactly the gap this finding closed.
  const start = java.indexOf("popup.setWebChromeClient(");
  const end = java.indexOf("dialog.show();", start);
  assert.ok(start !== -1 && end > start, "the popup's WebChromeClient block must exist");
  assert.match(
    java.slice(start, end),
    /public boolean onCreateWindow\(/,
    "the popup's WebChromeClient must implement onCreateWindow for nested windows",
  );
});

// ===========================================================================
// WAVE 12 (2026-12-18) -- untested helper wiring and a drifting test inventory.
// ===========================================================================

// ---------------------------------------------------------------------------
// W12-R2-F3: verify-catalog.ts was fixed to resolve ONE project id through
// catalog-project.mjs and to print the banner for that same id (the old banner
// hardcoded the staging id as "LIVE" while initializeApp honoured the env
// override). Nothing pinned the wiring, so a later edit could re-hardcode the
// staging id and every test would stay green.
// ---------------------------------------------------------------------------

test("verify-catalog resolves one project id and prints the matching banner", () => {
  const source = read("scripts/verify-catalog.ts");
  assert.match(
    source,
    /from "\.\/catalog-project\.mjs"/,
    "verify-catalog must import the shared catalog-project helper",
  );
  assert.match(source, /resolveCatalogProjectId\(\)/, "it must resolve through the helper");
  assert.match(
    source,
    /projectId: configuredProjectId/,
    "initializeApp must receive the resolved id, not a literal",
  );
  assert.match(
    source,
    /catalogBanner\(projectId\)/,
    "the banner must describe the effective project id",
  );
  assert.ok(
    !/burgonomics-7faa8/.test(source),
    "no project id may be hardcoded in verify-catalog: a literal is how the banner lied about the backend",
  );
});

// ---------------------------------------------------------------------------
// W12-R2-F4: tests/playwright/README.md said ui-a11y-gestures.config.ts was not
// present (it is) and that the prebuilt AppButton harness need not be committed
// (it is). A hand-maintained inventory drifts on the first added config, so the
// truth is derived from disk: every config is listed with its testMatch spec,
// no stale name survives, and the harness is described as committed-but-unused.
// ---------------------------------------------------------------------------

test("tests/playwright README inventory matches the configs on disk", () => {
  const dir = path.join(ROOT, "tests", "playwright");
  const readme = read("tests/playwright/README.md");
  const configs = fs.readdirSync(dir).filter((name) => name.endsWith(".config.ts"));
  assert.ok(configs.length >= 4, `only ${configs.length} configs found -- the scan is vacuous`);

  for (const configName of configs) {
    const config = fs.readFileSync(path.join(dir, configName), "utf8");
    const match = /testMatch:\s*"([^"]+)"/.exec(config);
    assert.ok(match, `${configName} must declare a literal testMatch`);
    const spec = match[1].replace(/^\*\*\//, "");
    assert.ok(fs.existsSync(path.join(dir, spec)), `${configName} points at missing spec ${spec}`);
    assert.ok(readme.includes(configName), `README must list ${configName}`);
    assert.ok(readme.includes(spec), `README must list ${spec}`);
  }

  // No stale name may survive: every *.config.ts the README names exists.
  for (const [, mentioned] of readme.matchAll(/`([A-Za-z0-9_.-]+\.config\.ts)`/g)) {
    assert.ok(configs.includes(mentioned), `README names ${mentioned}, which does not exist`);
  }

  // The generated harness is committed; the suite builds its own copy in %TEMP%.
  assert.ok(
    fs.existsSync(path.join(dir, "app-button-harness.html")),
    "the generated harness is committed",
  );
  assert.ok(!/does not need to be committed/.test(readme), "the harness IS committed");
  assert.match(
    readme,
    /never reads it/,
    "the README must say the suite ignores the committed HTML",
  );
});

// ===========================================================================
// WAVE 16 (2026-12-19) -- the Apple distribution doc must match the lane.
// ===========================================================================

// ---------------------------------------------------------------------------
// W16-R2-F03: NATIVE-RELEASE.md said "All present enables signed archive and
// IPA export only, never automatic upload", but ios-distribution.yml has an
// opt-in upload_to_testflight input that runs altool against App Store
// Connect. The doc now states both halves, and says the distribution lane
// fails closed instead of falling back to the archive_ios.py unsigned path
// (which stays reachable only when the script is run directly).
// ---------------------------------------------------------------------------

test("NATIVE-RELEASE.md states the signed-archive and opt-in upload contract ios-distribution implements", () => {
  const doc = read("NATIVE-RELEASE.md");
  const start = doc.indexOf("## Apple distribution secrets");
  assert.ok(start !== -1, "the Apple distribution secrets section must exist");
  const next = doc.indexOf("## Apple web association", start);
  assert.ok(next > start, "the section must be bounded by the next heading");
  const section = doc.slice(start, next);

  // The stale half-truth: export was described as the end of the lane, and the
  // unsigned fallback as the lane's default when no secret is set.
  assert.ok(
    !/signed archive and IPA export only, never automatic upload/.test(section),
    "the doc must not claim export is the end: upload_to_testflight exists",
  );
  assert.ok(
    !/None set means unsigned archive/.test(section),
    "the unsigned fallback must be scoped to the direct script, not the distribution lane",
  );
  assert.match(
    section,
    /All present enables the signed archive and IPA export/,
    "the doc must say what the complete secret set enables",
  );
  assert.match(section, /upload_to_testflight/, "the doc must name the separate upload input");
  assert.match(section, /TestFlight/, "the doc must say where the opt-in upload goes");
  assert.match(section, /never automatic/, "the doc must say the upload is never automatic");
  assert.match(
    section,
    /never submits for review/,
    "upload must not be confused with review submission",
  );
  assert.match(
    section,
    /ios-distribution\.yml[^.]*fails closed/,
    "the doc must state the distribution lane fails closed",
  );
  assert.match(
    section,
    /no unsigned archive path/,
    "the doc must state the distribution lane has no unsigned path",
  );
  assert.match(
    section,
    /archive_ios\.py[\s\S]{0,200}unsigned archive/,
    "the unsigned fallback must be attributed to the directly-run script",
  );

  // W17-R2-F5: signing_mode checks consent BEFORE completeness, so missing
  // secret names are only reported once IOS_DISTRIBUTION_OPT_IN is set; material
  // without consent is refused outright. The doc must describe both branches,
  // not collapse them into "partial configuration fails with the missing names".
  assert.ok(
    !/partial configuration fails with the missing names/.test(section),
    "the doc must not claim missing secret names are reported before consent",
  );
  assert.match(
    section,
    /without IOS_DISTRIBUTION_OPT_IN[^.]*refused/,
    "the doc must say signing material without consent is refused",
  );
  assert.match(
    section,
    /once opted in[^.]*missing secrets are named/,
    "the doc must scope the missing-names report to the opted-in branch",
  );

  // The workflow implements exactly that: opt-in upload, default off, gated
  // after the signed archive, and a completeness preflight that fails closed.
  const distribution = parseWorkflow(".github/workflows/ios-distribution.yml");
  const on = distribution.on ?? distribution[true];
  const input = on?.workflow_dispatch?.inputs?.upload_to_testflight;
  assert.ok(input, "upload_to_testflight input missing");
  assert.equal(input.type, "boolean");
  assert.equal(input.default, false, "the upload must default to OFF");

  const job = Object.values(distribution.jobs ?? {})[0];
  assert.ok(job, "ios-distribution.yml must declare its job");
  const steps = Array.isArray(job.steps) ? job.steps : [];
  const upload = steps.find((step) => /TestFlight/.test(String(step.name || "")));
  assert.ok(upload, "the TestFlight upload step must exist");
  assert.equal(
    upload.if,
    "${{ inputs.upload_to_testflight == true }}",
    "the upload must be gated on the ticked input",
  );
  const archiveIndex = steps.findIndex((step) => stepRunText(step).includes("archive_ios.py"));
  assert.ok(archiveIndex !== -1, "the archive step must exist");
  assert.ok(steps.indexOf(upload) > archiveIndex, "upload must run after the archive");
  assert.equal(
    steps[archiveIndex].env?.IOS_DISTRIBUTION_OPT_IN,
    "true",
    "only the archive step carries the consent token",
  );
  const preflightIndex = steps.findIndex((step) =>
    /iOS signing material is incomplete/.test(stepRunText(step)),
  );
  assert.ok(preflightIndex !== -1, "the signing completeness preflight must exist");
  assert.ok(preflightIndex < archiveIndex, "completeness must be checked before archiving");

  // The direct-script fallback the doc now scopes really exists, and it is
  // honest about producing no IPA.
  const archiveScript = read("scripts/archive_ios.py");
  assert.ok(archiveScript.includes("return 'unsigned'"), "the direct script keeps its fallback");
  assert.match(
    archiveScript,
    /Signing secrets absent: creating unsigned archive, not an IPA/,
    "the fallback must be honest about producing no IPA",
  );
});

// ---------------------------------------------------------------------------
// W19-R2-F2: android/gradle/wrapper/gradle-wrapper.properties declared
// gradle-8.14.3-all.zip without distributionSha256Sum, so the wrapper executed
// whatever the URL served (a tampered or truncated download included). The
// digest below is the official <distributionUrl>.sha256 from
// services.gradle.org, fetched and checked on 2026-12-19; the partner app pins
// the identical distribution and digest. A wrapper bump must update this pin
// deliberately, never silently.
// ---------------------------------------------------------------------------

test("the Gradle wrapper verifies its distribution with a pinned SHA-256", () => {
  const wrapper = read("android/gradle/wrapper/gradle-wrapper.properties");
  const url = /distributionUrl=.*gradle-([0-9.]+)-all\.zip/.exec(wrapper);
  assert.ok(url, "distributionUrl missing");
  const sha = /distributionSha256Sum=([0-9a-f]{64})/.exec(wrapper);
  assert.ok(sha, "distributionSha256Sum must pin the declared distribution (64 lowercase hex)");
  assert.equal(
    sha[1],
    "ed1a8d686605fd7c23bdf62c7fc7add1c5b23b2bbc3721e661934ef4a4911d7c",
    "wrapper checksum changed; re-fetch <distributionUrl>.sha256 and update deliberately",
  );
  assert.ok(
    wrapper.includes(`gradle-${url[1]}-all.zip`),
    "checksum must describe the declared version",
  );
});

// ===========================================================================
// WAVE 20 (2026-12-19) -- presentation claims and README command chains.
// ===========================================================================

// ---------------------------------------------------------------------------
// W20-R2-F01: generate_presentation.py still sold a Netlify serverless backend,
// the retired #FF6600 accent, a fixed 32/32 test count and client-created
// pending orders. Each is contradicted by the shipped tree: Firebase Cloud
// Functions own the server, styles.css/values/colors.xml carry #C2410C, the
// suite has no pinned count (README points at `npm test`), and firestore.rules
// makes order creation server-only (`allow create: if false` at orders).
// The deck itself is a generated local artifact (W23-R2-F01): *.pptx is
// gitignored, nothing here reads or regenerates the binary.
// ---------------------------------------------------------------------------

const PRESENTATION_SCRIPT = "scripts/generate_presentation.py";

/**
 * Native location surfaces the shells declare today. Both are when-in-use
 * only: AndroidManifest has no ACCESS_BACKGROUND_LOCATION, and Info.plist has
 * only NSLocationWhenInUseUsageDescription (UIBackgroundModes carries
 * remote-notification, not location). A background-location claim is false
 * until both flip, so the guard reads this instead of banning the words
 * forever.
 */
function backgroundLocationDeclared() {
  const manifest = read("android/app/src/main/AndroidManifest.xml");
  const plist = read("ios/App/App/Info.plist");
  return (
    /android:name="android\.permission\.ACCESS_BACKGROUND_LOCATION"/.test(manifest) &&
    /<key>NSLocationAlways(?:AndWhenInUse)?UsageDescription<\/key>/.test(plist)
  );
}

/**
 * W28-R2-P3-2: the Petpooja order push sets no vendor source tag, and
 * "D2C-APP" appears nowhere in the workspace, so the deck may not say orders
 * arrive in the Petpooja queue tagged like Swiggy/Zomato ones. A line that
 * states there is no such tag is honest and stays allowed.
 */
function inventedSourceTagClaims(text) {
  // `subject` is the vendor the claim is about: a denial excuses only the claim
  // it names ("no D2C-APP style tag" does not excuse a Swiggy tag).
  const claims = [
    [/\bD2C-APP\b/i, "invented D2C-APP source tag", /D2C-APP/i],
    [
      /\btagged\b[^.\n]*\b(?:Swiggy|Zomato)\b|\blike\s+(?:Swiggy|Zomato)\s+orders?\b/i,
      "invented Swiggy/Zomato-style order tag",
      /Swiggy|Zomato/i,
    ],
  ];
  /**
   * True when `clause` explicitly denies a tag for `subject`. Honest denials
   * come in several forms and all are accepted here: active ("no ... <subject>
   * ... tag"), passive ("not/never tagged (with) <subject>") and "untagged
   * (as|with) <subject>". The denial is claim-scoped: it must sit in the same
   * clause as the claim, so "tagged D2C-APP; no extra tag needed" still reports
   * the tag.
   */
  const denied = (clause, subject) =>
    [
      // active: "no D2C-APP tag", "not any Swiggy tag", "without a ... tag"
      `\\b(?:no|not|never|without)\\s+(?:a\\s+|any\\s+)?(?:${subject.source})[^.\\n]*\\btag\\b`,
      // passive: "not tagged D2C-APP", "never tagged with 'D2C-APP'"
      `\\b(?:not|never)\\s+tagged(?:\\s+with)?\\s+['"]?(?:${subject.source})\\b`,
      // "untagged as D2C-APP", "untagged with D2C-APP", "untagged D2C-APP"
      `\\buntagged(?:\\s+(?:as|with))?\\s+['"]?(?:${subject.source})\\b`,
    ].some((source) => new RegExp(source, "i").test(clause));
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .flatMap((line) =>
      line.split(/[.;]/).flatMap((clause) =>
        claims
          .filter(([pattern]) => pattern.test(clause))
          .filter(([, , subject]) => !denied(clause, subject))
          .map(([, label]) => label),
      ),
    );
}

/**
 * Labels of the stale claims still present in `text` (empty means clean).
 * `backgroundLocation` is injectable so fixtures can prove both branches
 * without depending on the current native declarations.
 */
function stalePresentationClaims(text, { backgroundLocation = backgroundLocationDeclared() } = {}) {
  const banned = [
    [/netlify/i, "Netlify"],
    [/#ff6600/i, "#FF6600"],
    [/\b32\/32\b/, "32/32"],
    [/customers can only create pending orders/i, "client-created pending orders"],
    // W25-R2-F01: firestore.rules denies order create/delete outright, but an
    // ALLOWLISTED operational update is still legal (staff `notes`; the
    // customer's whatsappOptIn/updatedAt), so a flat "clients cannot update
    // orders" is false. Status, money and dispatch fields stay server-only.
    [/cannot [^.\n]*update[^.\n]*orders?/i, "clients cannot update orders"],
    // W21-R2-F01: owner decisions taken after the deck was written.
    // 2026-11-20: loyalty retired in the customer app (no coins, tiers, points,
    // completion ring or milestone rewards; tests/loyalty-retired-customer.test.ts).
    [/Loyalty Profile|milestone rewards/i, "Loyalty Profile/milestone rewards"],
    // No reproducible source exists for a payment success rate, so none may be
    // printed.
    [/\b99\.8%/, "99.8% payment success rate"],
    // 2026-11-30: Razorpay Route per-order split transfers are retired; online
    // payments collect centrally and franchises are paid from month-end
    // statements (references/razorpay_payments.md §3, central collections).
    [
      /Razorpay Route|Route split transfer|automated split settlement/i,
      "Razorpay Route split settlement",
    ],
    // Per-outlet FSSAI licence is a release blocker (LEGAL-FACTS-NEEDED.md C2),
    // so the deck may not claim store readiness.
    [/100% PRODUCTION READY|Google Play Ready/i, "store-ready claim"],
    // W22-R2-F02: Google Play takes an Android App Bundle (AAB), not an APK;
    // android-build.yml uploads the AAB and README builds it with bundleRelease.
    [/APK to Google Play/i, "APK to Google Play"],
    // W22-R2-F03: Razorpay only collects ONLINE payments; COD and counter-UPI
    // are collected at the store, and the central collection model is decided.
    [/collects every order/i, "collects every order"],
    [/Payment Model Selection/i, "Payment Model Selection"],
    // W23-R2-F02: aggregator settlements arrive as a lump per cycle; the deck
    // may describe the reconciliation pain, not invent per-outlet routing.
    [/Direct Routing/i, "franchise direct routing"],
    // W23-R2-F03: delivery is prepaid online (Razorpay); cash is a counter lane
    // for takeaway/dine-in only (checkoutFeesTypes.ts, DELIVERY_ONLINE_ONLY_REASON).
    [/Cash on Delivery \(COD\) support/i, "unqualified COD support"],
    // W26-R2-P2-1: the native shells declare when-in-use location only (see
    // backgroundLocationDeclared). A background GPS claim is false while they
    // do -- but the guard follows the declarations, so it never becomes a ban
    // on a feature the app one day ships.
    ...(backgroundLocation
      ? []
      : [
          [
            /(?:background|always[- ]on)\s+(?:GPS\s+)?(?:geo)?location|location[^.\n]{0,20}\bin the background\b/i,
            "background location",
          ],
        ]),
    // W26-R2-P2-2: no WhatsApp sender exists in the backend
    // (functions/src/modules/notifications/whatsappConsent.ts: "There is no
    // WhatsApp sender in this repo yet"), and the invoice is a client-side
    // download/print (InvoiceDownloadButton + invoicePrint.ts), never a
    // dispatch. Consent surfaces exist, so the opt-in-qualified wording stays
    // allowed while the unqualified sender/dispatch claim does not.
    [
      /WhatsApp[^.\n]*(?:order )?(?:notification|dispatch)/i,
      "WhatsApp order notification/dispatch",
    ],
    [/invoice[^.\n]*(?:dispatch|WhatsApp)/i, "invoice dispatch"],
    // W27-R2-P3: physical KOT printer round-trips are UNVERIFIED
    // (PRODUCTION_HANDOFF), and the deck's own roadmap lists Petpooja live
    // binding as Phase 2 "Ready to Start". An unhedged instant/live KOT print
    // claim at the counter is therefore false; the qualified form ("KOT prints
    // at the counter once the printer and binding are live") stays allowed.
    [/\b(?:instant|live)\s+KOT\s+print(?:out|ing|s)?\b/i, "unhedged KOT print claim"],
  ];
  return [
    ...banned.filter(([pattern]) => pattern.test(text)).map(([, label]) => label),
    ...inventedSourceTagClaims(text),
  ];
}

/**
 * Type-safety claims that do not name the surface they cover. The app program
 * (`tsconfig.json`) and the CI test program (`tsconfig.test.json`) typecheck
 * cleanly, but the rest of tests/** is transpile-only with pre-existing errors
 * (tsconfig.test.json:23-29), so "100% type-safe" / "zero TypeScript errors"
 * is only true when the same line scopes it to those programs.
 */
function unqualifiedTypeSafetyClaims(text) {
  const scoped =
    /app (?:and|or) CI test|app program|CI test program|typechecked programs?|transpile-only|tracked follow-up/i;
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .filter((line) => /100% type-safe|zero TypeScript errors|codebase typechecks/i.test(line))
    .filter((line) => !scoped.test(line))
    .map((line) => `unqualified type-safety claim: ${line.trim()}`);
}

test("generate_presentation.py makes no stale backend, accent, test-count or order-write claim", () => {
  const script = read(PRESENTATION_SCRIPT);
  assert.deepEqual(
    stalePresentationClaims(script),
    [],
    "the deck script must not repeat claims the shipped tree contradicts",
  );

  // Non-vacuity: the real facts are named, not merely the stale ones removed.
  assert.match(script, /Firebase Cloud Functions/, "the server must be named");
  assert.match(script, /#C2410C/, "the real accent token must be named");
  assert.match(script, /`npm test`/, "the test entry point must be named, not a count");
  assert.match(script, /server-only/, "order creation must be described as server-only");
  // The shipped retention surface and collection model replace the stale ones.
  assert.match(script, /push notifications/i, "the retention surface must name push notifications");
  assert.match(script, /Reorder/i, "1-tap reorder must be named");
  assert.match(script, /Central Razorpay Collection/i, "the live collection model must be named");
  // W23-R2-F02/F03: the honest reconciliation pain replaces the routing claim,
  // and cash is scoped to the counter lanes instead of a blanket COD claim.
  assert.match(
    script,
    /Opaque Franchise Reconciliation/,
    "aggregator reconciliation must be described honestly",
  );
  assert.match(
    script,
    /cash or counter QR for takeaway & dine-in/i,
    "cash must be scoped to takeaway/dine-in; delivery stays prepaid online",
  );
  // W26-R2-P2-1/P2-2: the corrected claims are present, not merely the false
  // ones deleted -- foreground location, opt-in-scoped WhatsApp, local invoice.
  assert.match(script, /when-in-use only/, "the location claim must be scoped to when-in-use");
  assert.match(script, /only after opt-in/, "WhatsApp updates must be scoped to consent");
  assert.match(
    script,
    /Invoice available to download or print in the app/,
    "the invoice is a client-side download/print, not a dispatch",
  );
  // W27-R2-P3: the KOT step stays qualified -- the printer round-trip is
  // UNVERIFIED, so the deck may not print an unhedged present-tense claim.
  assert.match(
    script,
    /KOT prints at the counter once/,
    "the KOT step must name the condition (printer + binding live), not just the outcome",
  );
  assert.equal(
    backgroundLocationDeclared(),
    false,
    "the shells declare when-in-use location only; if background location is ever added, " +
      "the guard starts allowing the claim -- update this test and the deck deliberately",
  );

  // Negative fixture: the checker flags each banned claim it exists to catch.
  const fixture = [
    "Netlify serverless engine validates pricing",
    "Appetite Accent Orange (#FF6600)",
    "32/32 automated unit and parity tests",
    "Customers can only create pending orders",
    "Clients cannot create, update, or delete orders",
    "Customer Loyalty Profile with completion ring & milestone rewards",
    "99.8% payment success rate with instant refund fail-safes",
    "Option A: Razorpay Route (Split Transfers) with automated split settlement",
    "100% PRODUCTION READY: Google Play Ready",
    "Publish Android APK to Google Play Store",
    "One Razorpay account collects every order; franchise revenue is reconciled in month-end statements",
    "Topics for Discussion: Payment Model Selection",
    "No Franchise Direct Routing: payouts arrive as one lump",
    "Credit / Debit Cards, Netbanking & Cash on Delivery (COD) support.",
  ].join("\n");
  assert.deepEqual(stalePresentationClaims(fixture), [
    "Netlify",
    "#FF6600",
    "32/32",
    "client-created pending orders",
    "clients cannot update orders",
    "Loyalty Profile/milestone rewards",
    "99.8% payment success rate",
    "Razorpay Route split settlement",
    "store-ready claim",
    "APK to Google Play",
    "collects every order",
    "Payment Model Selection",
    "franchise direct routing",
    "unqualified COD support",
  ]);

  // W24-R2-F05 / W25-R2-F03: these patterns are case-insensitive like their
  // neighbours, so a lowercase restatement of the same claim is caught too.
  const lowercaseFixture = [
    "topics for discussion: payment model selection",
    "no franchise direct routing: payouts arrive as one lump",
    "credit / debit cards, netbanking & cash on delivery (cod) support.",
    "100% production ready: google play ready",
  ].join("\n");
  assert.deepEqual(stalePresentationClaims(lowercaseFixture), [
    // The store-ready pattern sits earlier in the banned list than the three
    // Wave 24 ones, so it is reported first.
    "store-ready claim",
    "Payment Model Selection",
    "franchise direct routing",
    "unqualified COD support",
  ]);

  // W26-R2-P2-1/P2-2: positive fixtures (the corrected wording), negative
  // fixtures (the old overclaims) and the conditional allowance. The native
  // shells declare when-in-use location only, and no WhatsApp sender exists, so
  // the deck may not claim background GPS or an unqualified WhatsApp/invoice
  // dispatch.
  const correctedClaims = [
    "foreground GPS geolocation (when-in-use only)",
    "Optional WhatsApp updates only after opt-in, where available.",
    "Invoice available to download or print in the app.",
    "Order is pushed to Petpooja; the KOT prints at the counter once the outlet printer and Petpooja binding are live.",
  ].join("\n");
  assert.deepEqual(
    stalePresentationClaims(correctedClaims, { backgroundLocation: false }),
    [],
    "the corrected deck wording must pass the guard",
  );
  assert.deepEqual(
    stalePresentationClaims("background GPS geolocation", { backgroundLocation: false }),
    ["background location"],
    "a background-location claim must be rejected while the shells are when-in-use only",
  );
  assert.deepEqual(
    stalePresentationClaims("background GPS geolocation", { backgroundLocation: true }),
    [],
    "the allowance must follow the native declarations, not be a blanket ban",
  );
  assert.deepEqual(
    stalePresentationClaims("direct WhatsApp order notification & digital invoice dispatch", {
      backgroundLocation: false,
    }),
    ["WhatsApp order notification/dispatch", "invoice dispatch"],
    "an unqualified WhatsApp sender / invoice dispatch claim must be rejected",
  );
  // W27-R2-P3: the deck's old Step 4 line. A KOT print at the counter is only
  // true once the outlet printer/binding is live, and that round-trip is
  // UNVERIFIED, so the present-tense overclaim must be rejected.
  assert.deepEqual(
    stalePresentationClaims(
      "Instant KOT printout at kitchen counter + live register display update. Zero staff typing.",
      { backgroundLocation: false },
    ),
    ["unhedged KOT print claim"],
    "an unhedged instant/live KOT print claim must be rejected",
  );

  // W28-R2-P3-2: the old D2C-APP line invented a Petpooja source tag and an
  // aggregator-style order flow; neither exists in the order push. The
  // corrected wording passes, and a line that explicitly denies the tag stays
  // allowed (the guard bans the claim, not the topic).
  assert.deepEqual(
    stalePresentationClaims(
      "• Zero Staff Retraining: once an outlet is bound, orders reach the Petpooja kitchen queue tagged 'D2C-APP', like Swiggy/Zomato orders.",
      { backgroundLocation: false },
    ),
    ["invented D2C-APP source tag", "invented Swiggy/Zomato-style order tag"],
    "an invented vendor source tag must be rejected",
  );
  assert.deepEqual(
    stalePresentationClaims(
      "• Zero Staff Retraining: once an outlet is bound, orders are pushed into its Petpooja queue; staff work in Petpooja as usual instead of re-entering each order.",
      { backgroundLocation: false },
    ),
    [],
    "the corrected Petpooja queue wording must pass",
  );
  assert.deepEqual(
    stalePresentationClaims("Orders arrive with no D2C-APP style tag.", {
      backgroundLocation: false,
    }),
    [],
    "an explicit denial of the tag is honest and stays allowed",
  );
  // W29-R2-P3-2: a trailing "no extra tag needed" must not excuse the tags the
  // same line just invented. Only a denial that names the tag does.
  assert.deepEqual(
    stalePresentationClaims("Orders arrive tagged 'D2C-APP' like Swiggy; no extra tag needed.", {
      backgroundLocation: false,
    }),
    ["invented D2C-APP source tag", "invented Swiggy/Zomato-style order tag"],
    "an unrelated denial in the same line must not hide an invented source tag",
  );
  // W30-R2-P3: honest PASSIVE denials are denials too. Each form below states
  // there is no such tag, so none may be reported as an invented one.
  for (const denial of [
    "Orders are not tagged D2C-APP.",
    "Orders are untagged as D2C-APP.",
    "Orders are never tagged with D2C-APP.",
    "Orders are not tagged Swiggy or Zomato.",
  ]) {
    assert.deepEqual(
      stalePresentationClaims(denial, { backgroundLocation: false }),
      [],
      `a passive/untagged denial must stay allowed: ${denial}`,
    );
  }
  // ...but the denial is scoped to the subject it names: denying the D2C tag
  // must not excuse an affirmative Swiggy tag in the same clause.
  assert.deepEqual(
    stalePresentationClaims("Orders are not tagged D2C-APP but arrive tagged Swiggy.", {
      backgroundLocation: false,
    }),
    ["invented Swiggy/Zomato-style order tag"],
    "a passive denial of one subject must not excuse an affirmative tag of another",
  );
  // The aggregator market reference on slide 2 is not an integration claim.
  assert.deepEqual(
    stalePresentationClaims("AGGREGATORS (SWIGGY / ZOMATO)", { backgroundLocation: false }),
    [],
    "naming the aggregators as a market category must not trip the source-tag guard",
  );
});

// ---------------------------------------------------------------------------
// W25-R2-F02: the deck claimed the whole codebase typechecks with zero errors.
// Only the app program (tsconfig.json) and the CI test program
// (tsconfig.test.json) do; the rest of tests/** is transpile-only with 194
// pre-existing errors (tests/rules 150, the rest 44) and ci.yml records that as
// a tracked follow-up. A repo-wide claim is false; a scoped one is not.
// ---------------------------------------------------------------------------

test("generate_presentation.py scopes its type-safety claim to the typechecked programs", () => {
  const script = read(PRESENTATION_SCRIPT);
  assert.deepEqual(unqualifiedTypeSafetyClaims(script), []);
  // Non-vacuity: the qualification is present, not just the overclaim removed.
  assert.match(
    script,
    /tracked follow-up/,
    "the remaining test tree must stay named as a follow-up",
  );
  assert.match(
    script,
    /transpile-only/,
    "the untypechecked test tree must be described accurately",
  );

  // Positive fixture: a claim scoped to the programs that really are clean.
  assert.deepEqual(
    unqualifiedTypeSafetyClaims(
      "The app and CI test programs typecheck with zero TypeScript errors; the remaining test tree is transpile-only and a tracked follow-up.",
    ),
    [],
  );
  // Negative fixtures: the old repo-wide overclaim and the bare badge.
  assert.deepEqual(
    unqualifiedTypeSafetyClaims("The codebase typechecks with zero TypeScript errors"),
    ["unqualified type-safety claim: The codebase typechecks with zero TypeScript errors"],
  );
  assert.deepEqual(unqualifiedTypeSafetyClaims("Zero Errors, 100% Type-Safe"), [
    "unqualified type-safety claim: Zero Errors, 100% Type-Safe",
  ]);
});

// ---------------------------------------------------------------------------
// W24-R2-F06: the deck printed owner-supplied projections as measured metrics
// -- store-level EBITDA +₹1.2L - ₹1.8L per outlet, a +35% re-order rate, 60fps
// on low- and high-end devices, "100% of UI shared with iOS" -- while only the
// headline ₹1.5 Cr - ₹3.0 Cr+ range was marked "Estimated". The numbers stay
// (they are the owner's), but each line carrying one must also say it is a
// modelled/illustrative estimate or a target, never a measurement.
// ---------------------------------------------------------------------------

/** Numeric projections whose own line carries no estimate/target qualifier. */
function unqualifiedProjectionClaims(text) {
  const projections = [
    ["+₹1.2L - ₹1.8L", "store-level EBITDA"],
    ["+35% higher repeat orders", "customer re-order rate"],
    ["60fps", "60fps"],
    ["100% of UI and business logic", "shared codebase"],
  ];
  const qualifier = /illustrative|modelled|modeled|estimate|estimated|target|not a measured/i;
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .flatMap((line) =>
      projections
        .filter(([needle]) => line.includes(needle) && !qualifier.test(line))
        .map(([, label]) => `unqualified projection: ${label} -- ${line.trim()}`),
    );
}

test("generate_presentation.py labels every numeric projection as an estimate", () => {
  const script = read(PRESENTATION_SCRIPT);
  assert.deepEqual(unqualifiedProjectionClaims(script), []);
  // Non-vacuity: the owner's figures still appear (they are qualified, not
  // deleted), and an unqualified restatement is rejected.
  for (const needle of [
    "+₹1.2L - ₹1.8L",
    "+35% higher repeat orders",
    "60fps",
    "100% of UI and business logic",
  ]) {
    assert.ok(script.includes(needle), `the owner figure ${needle} must stay in the deck`);
  }
  assert.deepEqual(
    unqualifiedProjectionClaims('p.text = "+35% higher repeat orders via push alerts"'),
    [
      'unqualified projection: customer re-order rate -- p.text = "+35% higher repeat orders via push alerts"',
    ],
  );
});

test("generate_presentation.py writes the deck inside the repository root", () => {
  const script = read(PRESENTATION_SCRIPT);
  // The deck is generated at the root of the app repo; the generator must
  // target that file whatever the current working directory is.
  assert.match(
    script,
    /output_path = os\.path\.join\(\s*base_dir,\s*"BURGONOMICS_Executive_Demo_Presentation\.pptx"\s*\)/,
    "output_path must resolve from base_dir (the repo root), not its parent directory",
  );
  assert.ok(
    !/os\.path\.dirname\(base_dir\)/.test(script),
    "the deck must never be written to the workspace parent",
  );
  assert.match(
    script,
    /refusing to write the presentation outside the repository/,
    "the generator must fail closed if the target ever leaves the repo root",
  );
});

// ---------------------------------------------------------------------------
// W28-R2-P3-3: the title slide hardcoded a month-year in a generator that is
// run on demand, so every deck built after that month shipped a stale date.
// The byline now formats the generation date; a month-year literal is refused.
// ---------------------------------------------------------------------------

/** Month-year literals in `text`, e.g. a hardcoded deck date. */
function hardcodedMonthLiterals(text) {
  const patterns = [
    // Full or abbreviated month name (optional period) plus a 4-digit year:
    // "March 2025", "Mar. 2025", "Dec 2026".
    /\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+\d{4}\b/gi,
    // ISO calendar fragment: "2026-12".
    /\b20\d{2}-\d{2}\b/g,
    // Date-constructor literal: datetime.date(2026, 12[, 1]) or datetime(...).
    /\b(?:datetime\.)?(?:date|datetime)\(\s*\d{4},\s*\d{1,2}\b/g,
  ];
  return patterns.flatMap((pattern) => [...text.matchAll(pattern)].map((match) => match[0]));
}

test("generate_presentation.py derives the title-slide month instead of hardcoding it", () => {
  const script = read(PRESENTATION_SCRIPT);
  assert.deepEqual(
    hardcodedMonthLiterals(script),
    [],
    "a month-year literal goes stale the next month; format the generation date instead",
  );
  assert.match(script, /import datetime/, "the generator must import datetime for the date");
  assert.match(
    script,
    /p3\.text = title_meta\(\)/,
    "the title byline must come from the helper, not a literal",
  );
  assert.match(
    script,
    /today = today or datetime\.date\.today\(\)/,
    "the helper must default to today and stay injectable for a deterministic check",
  );
  // Positive/negative fixtures for the literal scan. W29-R2-P3-3: the scan
  // used to see only full month names, so "Dec 2026", "2026-12" and a
  // date-constructor literal all slipped past while the title helper passed.
  assert.deepEqual(hardcodedMonthLiterals('p3.text = "Executive Pitch • March 2025"'), [
    "March 2025",
  ]);
  assert.deepEqual(hardcodedMonthLiterals('p3.text = "Executive Pitch • Dec 2026"'), ["Dec 2026"]);
  assert.deepEqual(hardcodedMonthLiterals('stamp = "2026-12"'), ["2026-12"]);
  assert.deepEqual(hardcodedMonthLiterals("stamp = datetime.date(2026, 12, 1)"), [
    "datetime.date(2026, 12",
  ]);
  assert.deepEqual(hardcodedMonthLiterals('today.strftime("%B %Y")'), []);
});

// ---------------------------------------------------------------------------
// W23-R2-F01: the deck used to be committed as a binary, so it silently drifted
// from the script that generates it and no guard could read it (a binary is not
// reviewable). It is a local generated artifact now: *.pptx is gitignored and
// marked binary, the README documents regeneration, and the generator says the
// deck is not tracked. This suite never reads, regenerates or edits the binary.
//
// W24-R2-F02: the guard only read .gitignore, which is vacuous against a deck
// that was force-added earlier -- an ignore rule cannot untrack a committed
// file. It now asks git for the tracked set and fails closed when git cannot
// answer.
// ---------------------------------------------------------------------------

/** True when `name` is ignored by the pinned `*.pptx` rule in `gitignore`. */
function pptxIgnored(gitignore, name) {
  const rules = gitignore
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
  return rules.includes("*.pptx") && /\.pptx$/i.test(name);
}

/**
 * Tracked `*.pptx` paths under `cwd`, asked of git itself. Throws when git
 * cannot answer (missing binary or non-zero exit): an unavailable check is a
 * failure, never a pass. `spawn` is injectable so the negative fixtures need no
 * scratch repository.
 */
function trackedPptx(cwd, spawn = spawnSync) {
  const result = spawn("git", ["ls-files", "-z", "--", "*.pptx"], { cwd, encoding: "utf8" });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`git ls-files failed (status ${result.status}): ${result.stderr}`);
  }
  return result.stdout.split("\0").filter(Boolean);
}

/** Fails when any `*.pptx` is tracked under `cwd`. */
function assertNoTrackedPptx(cwd, spawn = spawnSync) {
  assert.deepStrictEqual(
    trackedPptx(cwd, spawn),
    [],
    "the generated deck must stay untracked: *.pptx is gitignored, but an ignore rule cannot untrack a committed binary",
  );
}

test("the presentation deck is a generated, untracked artifact", () => {
  const gitignore = read(".gitignore");
  const gitattributes = read(".gitattributes");
  const readme = read("README.md");
  const script = read(PRESENTATION_SCRIPT);

  assert.ok(
    pptxIgnored(gitignore, "BURGONOMICS_Executive_Demo_Presentation.pptx"),
    "the generated deck must be gitignored, never committed",
  );
  // Negative fixture: the rule ignores the deck extension only, not notes or
  // renamed files beside it.
  assert.ok(!pptxIgnored(gitignore, "BURGONOMICS_Executive_Demo_Presentation.pptx.md"));
  assert.ok(!pptxIgnored(gitignore, "presentation-notes.txt"));

  // W24-R2-F02: the ignore rule is necessary, not sufficient -- it does nothing
  // to a deck that was force-added earlier. Ask git for the tracked set, and
  // fail closed when git cannot answer.
  assertNoTrackedPptx(ROOT);
  // Negative fixtures through an injected spawn (no scratch repo, so the guard
  // stays fast on Windows): a tracked deck fails the guard...
  assert.throws(
    () =>
      assertNoTrackedPptx("fixture", () => ({
        status: 0,
        stdout: "BURGONOMICS_Executive_Demo_Presentation.pptx\0",
        stderr: "",
      })),
    /must stay untracked/,
  );
  // ...and a git error is never a silent pass.
  assert.throws(
    () =>
      assertNoTrackedPptx("fixture", () => ({
        error: new Error("spawn git ENOENT"),
        status: null,
        stdout: "",
        stderr: "",
      })),
    /spawn git ENOENT/,
  );

  assert.match(
    gitattributes,
    /^\*\.pptx\s+binary\s*$/m,
    "a local .pptx must be marked binary, never line-ending normalised",
  );
  assert.match(
    readme,
    /python scripts\/generate_presentation\.py/,
    "README must document how to regenerate the deck",
  );
  assert.match(
    readme,
    /not a\s+committed binary/i,
    "README must say the deck is generated, not committed",
  );
  assert.match(
    script,
    /GENERATED LOCALLY|NOT tracked/i,
    "the generator itself must say the deck is a local, untracked artifact",
  );
});

// ---------------------------------------------------------------------------
// W20-R2-F03: README's Android release line chained four commands with `&&`,
// which Windows PowerShell 5.1 cannot run. The commands are one per line now,
// and the same rule is enforced over every command fence in the README.
//
// W21-R2-F03: the recipe still called the POSIX `./gradlew` wrapper script on a
// Windows workspace, and the guard only scanned fences tagged bash/sh/shell/
// console/powershell -- an untagged or `text` fence is still copy-pasted into a
// shell. Every fence is scanned now, and the Android recipe must stay the
// PowerShell form: `.\gradlew.bat`.
// ---------------------------------------------------------------------------

/**
 * Every fenced block in the README as [language, body]. Untagged fences are
 * included on purpose: a bare fence is still pasted into a shell. Fences may be
 * indented inside a list item, so the marker allows leading spaces/tabs.
 */
function readmeFences(readme) {
  return [...readme.matchAll(/^[ \t]*```([^\r\n]*)\r?\n([\s\S]*?)^[ \t]*```/gm)].map((match) => [
    match[1].trim().toLowerCase(),
    match[2],
  ]);
}

/** Command lines of a fence: trimmed, non-empty, non-comment. */
function fenceCommands(body) {
  return body
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
}

/** Languages of the fences that chain commands with `&&` (empty means clean). */
function chainedFenceLanguages(readme) {
  return readmeFences(readme)
    .filter(([, body]) => fenceCommands(body).some((command) => command.includes("&&")))
    .map(([language]) => language || "(untagged)");
}

test("README command fences are PowerShell-safe: no && chaining", () => {
  const readme = read("README.md");
  const fences = readmeFences(readme);
  assert.ok(fences.length >= 2, `expected README fences, saw ${fences.length}`);
  assert.deepEqual(
    chainedFenceLanguages(readme),
    [],
    "README fences chain with &&; Windows PowerShell 5.1 cannot run that",
  );

  // Negative fixtures: the scan covers EVERY fence, tagged or not.
  assert.deepEqual(chainedFenceLanguages("```\nnpm ci && npm test\n```"), ["(untagged)"]);
  assert.deepEqual(chainedFenceLanguages("```text\nnpm ci && npm test\n```"), ["text"]);
  assert.deepEqual(chainedFenceLanguages("```powershell\nnpm ci\nnpm test\n```"), []);

  // The Android release recipe runs on this Windows PowerShell 5.1 workspace:
  // the POSIX `./gradlew` shell script cannot run here, `.\gradlew.bat` can.
  const recipe = fences.find(([, body]) => body.includes("cap sync android"));
  assert.ok(recipe, "README must keep the Android release recipe");
  const [language, body] = recipe;
  assert.equal(language, "powershell", "the Android release recipe must be labelled PowerShell");
  const commands = fenceCommands(body);
  for (const command of [
    "npm run build:mobile",
    "npx cap sync android",
    "cd android",
    ".\\gradlew.bat bundleRelease",
  ]) {
    assert.ok(commands.includes(command), `README must keep \`${command}\` as its own line`);
  }
  assert.ok(
    !/\.\/gradlew(?!\.bat)/.test(body),
    "the PowerShell recipe must not invoke the POSIX ./gradlew wrapper script",
  );
});

// ===========================================================================
// WAVE 26 (2026-12-20) -- one marketing version, generated legal pages.
// ===========================================================================

// ---------------------------------------------------------------------------
// W26-R2-P3-1: package.json and APP.version (About) said 1.0.0 while the native
// release files said 1.0.1, so the About footer named a version no store
// artifact carried. All four declarations are one value now, and
// bump-release-version.mjs rewrites the mirrors on every bump
// (scripts/bump-release-version.test.mjs proves the rewrite behaviourally).
// ---------------------------------------------------------------------------

test("the marketing version is one value across native, package and About", () => {
  const props = Object.fromEntries(
    read("android/version.properties")
      .split(/\r?\n/)
      .map((line) => /^([A-Z_]+)=(.*)$/.exec(line.trim()))
      .filter(Boolean)
      .map((match) => [match[1], match[2].trim()]),
  );
  const marketing = props.VERSION_NAME;
  assert.match(marketing, /^\d+\.\d+\.\d+$/, "android VERSION_NAME must be X.Y.Z");

  const pbxproj = read("ios/App/App.xcodeproj/project.pbxproj");
  const distinct = (setting) => [
    ...new Set(
      [...pbxproj.matchAll(new RegExp(`${setting}\\s*=\\s*([^;]+);`, "g"))].map((m) => m[1].trim()),
    ),
  ];
  assert.deepEqual(
    distinct("MARKETING_VERSION"),
    [marketing],
    "iOS MARKETING_VERSION must equal Android VERSION_NAME",
  );
  assert.deepEqual(
    distinct("CURRENT_PROJECT_VERSION"),
    [props.VERSION_CODE],
    "iOS CURRENT_PROJECT_VERSION must equal Android VERSION_CODE",
  );

  const pkg = JSON.parse(read("package.json"));
  assert.equal(
    pkg.version,
    marketing,
    "package.json version must equal the native marketing version",
  );
  const lock = JSON.parse(read("package-lock.json"));
  assert.equal(lock.version, marketing, "the lock root version must agree");
  assert.equal(lock.packages[""].version, marketing, "the lock root package entry must agree");

  const appVersion = /version:\s*"([^"]+)"/.exec(read("src/core/constants/app.ts"))?.[1];
  assert.equal(
    appVersion,
    marketing,
    "APP.version (About) must equal the native marketing version",
  );
  assert.match(
    read(".env.example"),
    new RegExp(`^VITE_APP_VERSION=${marketing.replace(/\./g, "\\.")}$`, "m"),
    ".env.example VITE_APP_VERSION must equal the native marketing version",
  );
  assert.match(
    read("vitest.setup.ts"),
    new RegExp(`process\\.env\\.VITE_APP_VERSION = "${marketing.replace(/\./g, "\\.")}";`),
    "vitest.setup.ts VITE_APP_VERSION must equal the native marketing version",
  );
  assert.match(
    read("src/core/config/env.ts"),
    new RegExp(`readEnv\\("VITE_APP_VERSION", "${marketing.replace(/\./g, "\\.")}"\\)`),
    "env.ts VITE_APP_VERSION fallback must equal the native marketing version",
  );
});

// ---------------------------------------------------------------------------
// W27-R2-P3: android/app/build.gradle used to default vCode=1 / vName="1.0.0"
// when version.properties was missing, unreadable or incomplete, and
// scripts/bump-release-version.mjs defaulted a missing VERSION_NAME to
// "1.0.0". A stripped checkout then built as versionCode 1 -- a value Play
// Console rejects -- and the marketing mirrors silently resynced to 1.0.0.
// Both fail closed now; this guard keeps the fallback literals out.
// ---------------------------------------------------------------------------

test("Android version resolution fails closed: no 1 / 1.0.0 fallback remains", () => {
  const gradle = codeLines(read("android/app/build.gradle"));
  assert.match(gradle, /versionPropsFile\.exists\(\)/, "the missing-file branch must be explicit");
  assert.match(gradle, /GradleException/, "an invalid version file must fail configuration");
  assert.match(gradle, /VERSION_CODE/, "the error path must name VERSION_CODE");
  assert.match(gradle, /VERSION_NAME/, "the error path must name VERSION_NAME");
  assert.match(gradle, /version\.properties/, "the error path must name the file");
  assert.match(gradle, /2100000000/, "the versionCode ceiling must be enforced");
  assert.match(gradle, /\\d\+\\\.\\d\+\\\.\\d\+/, "the X.Y.Z name shape must be enforced");
  // The old fail-open literals, in any of their spellings.
  for (const pattern of [
    /\bvCode\s*=\s*1\b/,
    /\bvName\s*=\s*["']1\.0\.0["']/,
    /\?\:\s*["']1(?:\.0\.0)?["']/,
  ]) {
    assert.doesNotMatch(gradle, pattern, `build.gradle must not fall back to ${pattern}`);
  }

  const bump = read("scripts/bump-release-version.mjs");
  assert.match(bump, /has no VERSION_NAME/, "the bump script must refuse a missing VERSION_NAME");
  assert.doesNotMatch(
    bump,
    /VERSION_NAME\s*\?\?\s*["']1\.0\.0["']/,
    "bump-release-version.mjs must not default VERSION_NAME to 1.0.0",
  );
});

// ---------------------------------------------------------------------------
// W26-R2-P3-2: public/legal/*.html is generated output (scripts/render-legal-
// html.ts) and `npm run format` is `prettier --write .`. Prettier disagreed
// with every committed page, so one format run would silently rewrite them and
// turn the byte-comparing `--check` gate red. The generated tree is
// prettier-ignored now; its committed contents stay untouched.
// ---------------------------------------------------------------------------

test(".prettierignore keeps the generated legal HTML out of `npm run format`", () => {
  const ignore = read(".prettierignore")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
  const covered = (file) =>
    ignore.some((rule) => {
      const pattern = rule.replace(/\/+$/, "");
      return file === pattern || file.startsWith(`${pattern}/`);
    });

  const legalRoot = path.join(ROOT, "public", "legal");
  const pages = fs
    .readdirSync(legalRoot, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() && fs.existsSync(path.join(legalRoot, entry.name, "index.html")),
    )
    .map((entry) => `public/legal/${entry.name}/index.html`);
  assert.ok(pages.length >= 5, `only ${pages.length} legal pages found`);
  for (const page of ["public/legal/index.html", ...pages]) {
    assert.ok(covered(page), `${page} is generated; prettier --write must not reformat it`);
  }

  // Negative control: the rule covers the generated tree only.
  assert.ok(!covered("index.html"), "the hand-written shell stays formattable");
  assert.ok(!covered("src/core/constants/app.ts"), "hand-written source stays formattable");
});

// ---------------------------------------------------------------------------
// P3-1 (2026-12-21 customer audit): both signed release lanes built the web
// bundle and synced it straight into the native project. The boot budget was
// only enforced on ci.yml's staging build, so a release could package a bundle
// over budget. Each lane must measure the shipped artifact (dist/mobile) after
// `npm run build:mobile` and before `cap sync`.
// ---------------------------------------------------------------------------

test("release lanes enforce the mobile boot budget on the shipped artifact before cap sync", () => {
  const lanes = [
    { workflow: "android-build.yml", job: "build-android", sync: "npx cap sync android" },
    { workflow: "ios-distribution.yml", job: "distribute-ios", sync: "npx cap sync ios" },
  ];
  for (const lane of lanes) {
    const workflow = parseWorkflow(`.github/workflows/${lane.workflow}`);
    const steps = workflow.jobs?.[lane.job]?.steps;
    assert.ok(Array.isArray(steps), `${lane.workflow} must keep the ${lane.job} job steps`);
    // The build/sync commands live in run: text; concatenate the lane's runs in
    // order so a budget step in a separate step counts exactly like one inside
    // the build step.
    const runText = steps.map(stepRunText).join("\n");
    const buildAt = runText.indexOf("npm run build:mobile");
    const budgetAt = runText.indexOf("node scripts/check-boot-budget.mjs --dist=dist/mobile");
    const syncAt = runText.indexOf(lane.sync);
    assert.ok(buildAt !== -1, `${lane.workflow} must build the mobile bundle`);
    assert.ok(
      budgetAt !== -1,
      `${lane.workflow} must run the boot budget on the shipped artifact (--dist=dist/mobile)`,
    );
    assert.ok(syncAt !== -1, `${lane.workflow} must sync Capacitor (${lane.sync})`);
    assert.ok(buildAt < budgetAt, `${lane.workflow}: the budget must follow the build`);
    assert.ok(budgetAt < syncAt, `${lane.workflow}: the budget must run before cap sync`);
  }
});

// ---------------------------------------------------------------------------
// 2026-12-21: production Android WebView origin. Firebase Phone Auth rejects
// Capacitor's default https://localhost origin; Capacitor 8's
// server.hostname/androidScheme lets the packaged app run on the authorized
// burgonomics.web.app origin while the assets stay bundled and served
// locally. The patch is applied ONLY on the production Android release lane,
// after cap sync and before the signed Gradle build; staging keeps the
// default origin.
// ---------------------------------------------------------------------------

const ORIGIN_PATCH = "node scripts/apply-android-origin.mjs";

test("android release lane applies the production WebView origin after cap sync, before Gradle", () => {
  const workflow = parseWorkflow(".github/workflows/android-build.yml");
  const steps = workflow.jobs?.["build-android"]?.steps;
  assert.ok(Array.isArray(steps), "android-build.yml must keep the build-android job steps");
  const runText = steps.map(stepRunText).join("\n");
  const syncAt = runText.indexOf("npx cap sync android");
  const applyAt = runText.indexOf(ORIGIN_PATCH);
  const gradleAt = runText.indexOf("./gradlew assembleRelease bundleRelease");
  assert.ok(syncAt !== -1, "the release lane must sync Capacitor");
  assert.ok(applyAt !== -1, "the release lane must apply the production WebView origin");
  assert.ok(gradleAt !== -1, "the release lane must build the signed artifacts");
  assert.ok(syncAt < applyAt, "the patch rewrites cap-sync output: it must run after the sync");
  assert.ok(applyAt < gradleAt, "the patch must run before the signed Gradle build");
  assert.ok(
    !runText.includes(`${ORIGIN_PATCH} --host`),
    "the lane must not override the script's host allowlist",
  );
});

test("staging lanes keep the default WebView origin (no origin patch)", () => {
  assert.ok(
    !read(".github/workflows/ci.yml").includes("apply-android-origin"),
    "ci.yml's staging Android compile lane must not patch the origin",
  );
  const scripts = JSON.parse(read("package.json")).scripts;
  assert.equal(
    scripts["cap:sync:android"],
    "npm run build:mobile && npx cap sync android",
    "the staging sync script must stay untouched",
  );
  assert.match(
    scripts["cap:sync:android:prod"],
    /npx cap sync android && node scripts\/apply-android-origin\.mjs$/,
    "the production sync script must patch the origin after cap sync",
  );
});

// ---------------------------------------------------------------------------
// Wave C8 (P-42, 2026-12-27): shared Xcode scheme + menu-asset AAB ceiling.
// Without a committed shared scheme, CI/checkouts passing `-scheme App` rely
// on Xcode auto-generating one. The menu-asset ceiling catches a regression
// back to the 2026-10-09 249 MB AAB (current AAB is 30.45 MB / 29.04 MiB).
// ---------------------------------------------------------------------------

test("shared iOS App.xcscheme exists and targets the PBXNativeTarget App in project.pbxproj", () => {
  const schemeRel = "ios/App/App.xcodeproj/xcshareddata/xcschemes/App.xcscheme";
  assert.ok(fs.existsSync(path.join(ROOT, schemeRel)), `missing shared scheme ${schemeRel}`);
  const scheme = read(schemeRel);
  const pbx = read("ios/App/App.xcodeproj/project.pbxproj");
  const targetMatch = /([0-9A-F]{24}) \/\* App \*\/ = \{\s*isa = PBXNativeTarget;/.exec(pbx);
  assert.ok(targetMatch, "could not locate PBXNativeTarget App in project.pbxproj");
  const targetId = targetMatch[1];

  assert.match(scheme, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.match(scheme, /<Scheme\b[^>]*\bversion = "1\.7"/);
  const refs = [...scheme.matchAll(/<BuildableReference\b[^>]*>/g)].map((m) => m[0]);
  assert.ok(
    refs.length >= 3,
    `expected Build/Launch/Profile BuildableReferences, got ${refs.length}`,
  );
  for (const ref of refs) {
    assert.match(ref, new RegExp(`BlueprintIdentifier = "${targetId}"`));
    assert.match(ref, /BuildableName = "App\.app"/);
    assert.match(ref, /BlueprintName = "App"/);
    assert.match(ref, /ReferencedContainer = "container:App\.xcodeproj"/);
  }
  assert.match(scheme, /<ArchiveAction\b[^>]*\bbuildConfiguration = "Release"/);
});

test("public/images/menu stays within the AAB asset size ceiling", () => {
  const menuDir = path.join(ROOT, "public", "images", "menu");
  let totalBytes = 0;
  const oversized = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        const size = fs.statSync(full).size;
        totalBytes += size;
        if (size > 700 * 1024) {
          oversized.push(`${path.relative(menuDir, full)} (${size} B)`);
        }
      }
    }
  };
  walk(menuDir);
  assert.deepStrictEqual(
    oversized,
    [],
    `menu assets exceed 700 KiB per file: ${oversized.join(", ")}`,
  );
  assert.ok(
    totalBytes <= 25 * 1024 * 1024,
    `public/images/menu (${totalBytes} B) exceeds 25 MiB AAB asset ceiling`,
  );
});
