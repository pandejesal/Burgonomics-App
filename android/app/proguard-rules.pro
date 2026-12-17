# Add project specific ProGuard rules here.
# This file is NOT wired into app/build.gradle yet: the release build keeps
# minifyEnabled false, because R8 would strip classes the Capacitor bridge
# resolves reflectively and no device-verified release build exists. These
# keeps are the starting set for when R8 is enabled -- re-add the proguardFiles
# line at the same time.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

# ── Capacitor / WebView keep rules ──────────────────────────────────────
# Keep the Capacitor bridge and plugin classes so native ↔ JS communication works.
-keep class com.getcapacitor.** { *; }
-keep class com.burgonomics.** { *; }

# Keep JavaScript interface methods for WebView bridge.
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}

# Keep Cordova plugin classes (used by capacitor-cordova-android-plugins).
-keep class org.apache.cordova.** { *; }

# ── AndroidX / Support ──────────────────────────────────────────────────
-keep class androidx.core.app.CoreComponentFactory { *; }

# ── Preserve line number information for debugging stack traces ─────────
-keepattributes SourceFile,LineNumberTable

# Hide the original source file name in stack traces.
-renamesourcefileattribute SourceFile

# ── Suppress common R8 warnings for libraries ──────────────────────────
-dontwarn org.apache.cordova.**
-dontwarn com.getcapacitor.**
