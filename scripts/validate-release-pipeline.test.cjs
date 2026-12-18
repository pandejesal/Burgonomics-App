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

/** Executable lines of a shell-ish file: comment-only lines are dropped. */
function executableLines(text) {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .filter((line) => !line.trim().startsWith("#"));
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
    for (const [index, line] of executableLines(read(rel)).entries()) {
      if (!/(?:^|[\s;&|(])npm\s+ci\b/.test(line)) continue;
      locations.push(`${rel}:${index + 1}`);
      if (!line.includes("--ignore-scripts")) offenders.push(`${rel}:${index + 1}: ${line.trim()}`);
    }
    // `npm install` performs the same lifecycle hooks, so it is only acceptable
    // when it disables them (the lane's ephemeral --prefix toolchain install).
    for (const [index, line] of executableLines(read(rel)).entries()) {
      if (!/(?:^|[\s;&|(])npm\s+install\b/.test(line)) continue;
      if (line.includes("--ignore-scripts")) continue;
      offenders.push(`${rel}:${index + 1}: ${line.trim()} (add --ignore-scripts)`);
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

  // mac-build.sh is the Mac archive/notarize path: the one place a postinstall
  // hook would run on a signing machine with the release keychain unlocked.
  const macBuild = read("mac-build.sh");
  const installs = executableLines(macBuild).filter((line) =>
    /^\s*npm\s+(ci|install)\b/.test(line),
  );
  assert.ok(installs.length >= 2, `mac-build.sh installs not found (${installs.length})`);
  for (const line of installs) {
    assert.ok(
      line.includes("--ignore-scripts"),
      `mac-build.sh must pass --ignore-scripts: ${line}`,
    );
  }
  assert.ok(
    /npm ci --ignore-scripts/.test(macBuild) && /npm install --ignore-scripts/.test(macBuild),
    "mac-build.sh must disable lifecycle scripts on both install branches",
  );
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

test("customer WKAppBoundDomains align with customer hosts (no partner host)", () => {
  const plist = read("ios/App/App/Info.plist");
  const block = plist.slice(plist.indexOf("WKAppBoundDomains"));
  for (const host of ["burgonomics.web.app", "checkout.razorpay.com"]) {
    assert.ok(block.includes(`<string>${host}</string>`), `${host} missing from WKAppBoundDomains`);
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
      !block.includes(`<string>${host}</string>`),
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
  // The Firebase project domain serves the staging deploy, not this app's AASA.
  assert.ok(
    !array.includes("firebaseapp.com"),
    "a Firebase project domain must not be an associated domain (it is a WKAppBoundDomain instead)",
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
  assert.deepEqual(prefixes, ["/menu/", "/orders/", "/profile/"]);
});

test("capacitor.config.json (when generated) does not drift from capacitor.config.ts", () => {
  const ts = read("capacitor.config.ts");
  const appId = /appId:\s*"([^"]+)"/.exec(ts)[1];
  const webDir = /webDir:\s*"([^"]+)"/.exec(ts)[1];
  const jsonPath = path.join(ROOT, "capacitor.config.json");
  if (fs.existsSync(jsonPath)) {
    const json = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
    assert.strictEqual(
      json.appId,
      appId,
      "generated capacitor.config.json appId drifted from the .ts source",
    );
    assert.strictEqual(
      json.webDir,
      webDir,
      "generated capacitor.config.json webDir drifted from the .ts source",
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

const plistArray = (plist, key) => {
  const keyIndex = plist.indexOf(`<key>${key}</key>`);
  assert.ok(keyIndex !== -1, `${key} missing from Info.plist`);
  const start = plist.indexOf("<array>", keyIndex);
  const end = plist.indexOf("</array>", start);
  assert.ok(start !== -1 && end > start, `${key} has no <array> block`);
  return [...plist.slice(start, end).matchAll(/<string>([^<]+)<\/string>/g)].map((m) => m[1]);
};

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
  for (const [name, text] of [
    ["README.md", readme],
    ["capacitor.config.ts", capacitor],
  ]) {
    for (const claim of [
      /TanStack Start/,
      /\bNitro\b/,
      /\bSSR\b/,
      /server-rendered (?:app|frontend)/,
    ]) {
      assert.ok(
        !claim.test(text),
        `${name} still claims ${claim}: the app is a static Vite SPA packaged by Capacitor`,
      );
    }
  }
  assert.match(readme, /single-page app/i, "README must state the real architecture");
  assert.match(capacitor, /static Vite single-page app/, "capacitor.config.ts must match it");

  // A test count in prose drifts on the first added test; the script is the source.
  assert.ok(
    !/\b200 (?:automated )?tests\b|\b33 test suites\b/.test(readme),
    "README must not pin a test count — point at `npm test` instead",
  );
  assert.match(readme, /npm test/, "README must point at the package script");

  // Absolute Windows file URLs break for every other checkout and for GitHub.
  assert.ok(!/file:\/\/\/c:\/Users/i.test(readme), "README must not link file:///c:/Users paths");
  for (const target of ["../RELEASE_AND_INTEGRATION_GUIDE.md", "../STORE_SUBMISSION_GUIDE.md"]) {
    assert.ok(readme.includes(`](${target})`), `README must link ${target} repo-relatively`);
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
// W7-R7-F7 (2026-12-18): AGENTS.md linked the workspace docs with absolute
// `file:///c:/Users/...` URLs, which resolve on exactly one machine. Relative
// links from the app repo root work in every checkout.
// ---------------------------------------------------------------------------

test("AGENTS.md links the workspace docs relatively, not by absolute file URL", () => {
  const agents = read("AGENTS.md");
  assert.ok(
    !/file:\/\/\/[A-Za-z]:\//.test(agents),
    "AGENTS.md must not link file:///c:/... paths: they only resolve on one machine",
  );
  // The targets live in the parent Burgonomics workspace checkout; a standalone
  // customer-repo CI clone only has this repo, so target existence is checked
  // when the workspace is present (root guard checks it in the monorepo lane).
  const workspaceRoot = path.resolve(ROOT, "..");
  const hasWorkspace = fs.existsSync(path.join(workspaceRoot, "GEMINI.md"));
  for (const target of [
    "../GEMINI.md",
    "../CONTEXT.md",
    "../_config",
    "../references",
    "../stages",
  ]) {
    assert.ok(
      agents.includes(`](${target})`),
      `AGENTS.md must link ${target} relative to the app repo root`,
    );
    if (hasWorkspace) {
      assert.ok(
        fs.existsSync(path.join(ROOT, target)),
        `${target} must exist relative to the app repo root, or the link is dead`,
      );
    }
  }
});
