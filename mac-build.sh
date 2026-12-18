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

# 3. Check for CocoaPods
if ! command -v pod &> /dev/null; then
    echo "❌ CocoaPods is not installed. Capacitor requires CocoaPods to install iOS native dependencies."
    echo "Attempting to install CocoaPods using Homebrew..."
    
    if command -v brew &> /dev/null; then
        brew install cocoapods
    else
        echo "❌ Homebrew is not installed. Please run this command in terminal to install CocoaPods:"
        echo "   sudo gem install cocoapods"
        echo "Then re-run this script."
        exit 1
    fi
fi
echo "✅ CocoaPods is installed ($(pod --version))"

echo ""
echo "================================================="
echo "   Installing Dependencies & Building Web App"
echo "================================================="
echo ""

# Install dependencies (using npm ci for a clean install if package-lock exists).
# Lifecycle scripts are disabled everywhere in this repo's dependency policy:
# a package postinstall must never run on a release/archive machine. The
# committed root .npmrc supplies --legacy-peer-deps.
if [ -f "package-lock.json" ]; then
    echo "📦 Running npm ci..."
    npm ci --ignore-scripts
else
    echo "📦 Running npm install..."
    npm install --ignore-scripts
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

# Normalise the SPM package graph. This MUST run AFTER `cap sync`: the CLI
# regenerates ios/App/CapApp-SPM/Package.swift with `exact: "8.5.2"`, while
# @capacitor/push-notifications@8.1.2 hard-pins `exact: "8.5.0"`. SwiftPM
# intersects those two constraints to an empty set, so Xcode would fail to
# resolve packages. See the header comment in scripts/patch-ios-spm.js.
echo "🔧 Normalising the Swift package graph..."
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
