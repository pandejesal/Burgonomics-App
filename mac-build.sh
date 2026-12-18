#!/bin/bash

# Exit immediately if a command exits with a non-zero status
set -e

echo "================================================="
echo "   Burgonomics Mac Build Automation Script"
echo "================================================="
echo ""

# 1. Check for Node.js
if ! command -v node &> /dev/null; then
    echo "❌ Node.js is not installed."
    echo "Please install Node.js from https://nodejs.org/ or via Homebrew (brew install node)"
    exit 1
fi
echo "✅ Node.js is installed ($(node -v))"

# 2. Check for npm
if ! command -v npm &> /dev/null; then
    echo "❌ npm is not installed."
    exit 1
fi
echo "✅ npm is installed ($(npm -v))"

echo ""
echo "================================================="
echo "   Installing Dependencies & Building Web App"
echo "================================================="
echo ""

# Install dependencies (using npm ci for a clean install if package-lock exists).
# Lifecycle scripts are disabled everywhere in this repo's dependency policy:
# a package postinstall must never run on a release/archive machine. The
# committed root .npmrc sets legacy-peer-deps, and the flag is ALSO passed
# explicitly (docs/customer-dependency-policy.md): npm documents that a lock
# built with it must be installed with it, and a machine that ignores .npmrc
# would otherwise re-shape the peer graph.
if [ -f "package-lock.json" ]; then
    echo "📦 Running npm ci..."
    npm ci --ignore-scripts --legacy-peer-deps
else
    echo "📦 Running npm install..."
    npm install --ignore-scripts --legacy-peer-deps
fi

# Build the Vite React app
echo "🔨 Building frontend web assets..."
npm run build:mobile

echo ""
echo "================================================="
echo "   Syncing Capacitor iOS Native Project"
echo "================================================="
echo ""

# Run capacitor sync
echo "🔄 Running npx cap sync ios..."
npx cap sync ios

# Firebase/SPM configuration MUST run after `cap sync` (it regenerates
# Package.swift) and BEFORE patch-ios-spm below -- the same order as
# `npm run cap:sync:ios`. It also fails closed when
# ios/App/App/GoogleService-Info.plist is absent on a fresh clone
# (gitignored): supply GOOGLE_SERVICE_INFO_PLIST_BASE64 or drop in the
# real plist, or this script stops here instead of opening a broken Xcode
# project.
echo "🔧 Configuring Firebase iOS packages (fails closed without GoogleService-Info.plist)..."
node scripts/configure-ios-firebase.mjs

# Validate the SPM package graph. This MUST run AFTER `cap sync`: the CLI
# regenerates ios/App/CapApp-SPM/Package.swift with an exact pin matching the
# installed @capacitor/ios (8.6.0), while the plugin manifests declare
# `.package(url: ".../capacitor-swift-pm.git", from: "8.0.0")` — a RANGE that
# already admits 8.6.0. The step validates the generated app pin and every
# plugin constraint against the installed graph; it does NOT re-pin plugins
# (an earlier version blanket-rewrote manifests to a lower exact pin, which
# downgraded the native runtime without any lockfile record). It also rewrites
# the known-broken vendor Swift sources and normalises the aggregator's
# deployment target. Any conflict fails closed. See the header comment in
# scripts/patch-ios-spm.js.
echo "🔧 Validating the Swift package graph..."
node scripts/patch-ios-spm.js

echo ""
echo "================================================="
echo "   Success! Launching Xcode..."
echo "================================================="
echo ""
echo "In Xcode, please do the following:"
echo "1. Click 'App' in the left navigator (with the blue icon)"
echo "2. Go to 'Signing & Capabilities' tab"
echo "3. Select your Apple Developer Team in the dropdown"
echo "4. In the top menu bar, go to Product -> Destination -> Any iOS Device (arm64)"
echo "5. Finally, go to Product -> Archive"
echo ""
echo "Before you ship to the App Store (not needed for a local test build):"
echo "- Pass your real 10-character Apple Team ID as TEAM_ID when you rebuild:"
echo "    TEAM_ID=YOURTEAMID npm run build:mobile"
echo "  scripts/generate-aasa.mjs writes public/.well-known/apple-app-site-association"
echo "  from that variable: unset removes the file, a placeholder fails the build."
echo "  YOURTEAMID is a deliberately invalid example: any value containing TEAMID"
echo "  is rejected, so copying the line verbatim fails the build instead of"
echo "  publishing a fabricated Apple team id."
echo "  Then redeploy hosting. Universal links stay dead until you do."
echo "- Optional preflight from the Burgonomics root workspace:"
echo "  node scripts/validate-mobile-hosting.cjs"
echo ""

# Open Xcode workspace
npx cap open ios
