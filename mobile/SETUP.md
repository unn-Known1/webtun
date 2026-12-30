# WebTun Mobile — Setup & Release Runbook

This directory contains the Capacitor shell, Host Launcher UI, custom native bridges, security/privacy configs, icons, and CI scripts for the WebTun Android and iOS companion apps (`io.github.unnknown1.webtun`).

Because `android/gradlew` and `ios/App/App.xcworkspace` require local Android/Xcode toolchains, run the one-time bootstrap below on your workstation and commit the generated files.

## Prerequisites

- **Node.js ≥ 20** and npm
- **Android:** JDK 21, Android Studio / Android SDK (`compileSdk 35`, `minSdk 24`)
- **iOS (macOS only):** Xcode 16+, CocoaPods (`brew install cocoapods`)
- **Optional (store uploads):** Fastlane (`gem install fastlane`)

## 1. Install Dependencies & Lockfile

```bash
cd mobile
npm install
npm run check
npm run sync:version:check
```

Commit `mobile/package-lock.json` so CI workflows can use `npm ci`, caching, and SPDX SBOM generation.

## 2. Bootstrap Native Projects (One-Time)

`npx cap add` requires the target `android/` or `ios/` folder to not exist yet. Back up the committed custom WebTun files, generate the standard Capacitor wrappers, and restore the custom files on top.

### Android

```bash
cd mobile
cp -a android /tmp/webtun-android-custom
rm -rf android
npx cap add android

# Restore custom WebTun Android files over generated wrapper
cp -a /tmp/webtun-android-custom/app/build.gradle android/app/build.gradle
cp -a /tmp/webtun-android-custom/app/proguard-rules.pro android/app/proguard-rules.pro
cp -a /tmp/webtun-android-custom/app/src/main/AndroidManifest.xml android/app/src/main/AndroidManifest.xml
cp -a /tmp/webtun-android-custom/app/src/main/java/io/github/unnknown1/webtun/MainActivity.java android/app/src/main/java/io/github/unnknown1/webtun/MainActivity.java
cp -a /tmp/webtun-android-custom/app/src/main/res/values/strings.xml android/app/src/main/res/values/strings.xml
cp -a /tmp/webtun-android-custom/app/src/main/res/values/styles.xml android/app/src/main/res/values/styles.xml
cp -a /tmp/webtun-android-custom/app/src/main/res/xml android/app/src/main/res/
cp -a /tmp/webtun-android-custom/fastlane android/
rm -rf /tmp/webtun-android-custom
```

### iOS (macOS)

```bash
cd mobile
cp -a ios /tmp/webtun-ios-custom
rm -rf ios
npx cap add ios

# Restore custom WebTun iOS files over generated wrapper
cp -a /tmp/webtun-ios-custom/ExportOptions.plist ios/ExportOptions.plist
cp -a /tmp/webtun-ios-custom/fastlane ios/
cp -a /tmp/webtun-ios-custom/App/App/AppDelegate.swift ios/App/App/AppDelegate.swift
cp -a /tmp/webtun-ios-custom/App/App/WebTunBridge.swift ios/App/App/WebTunBridge.swift
cp -a /tmp/webtun-ios-custom/App/App/WebTunViewController.swift ios/App/App/WebTunViewController.swift
cp -a /tmp/webtun-ios-custom/App/App/Info.plist ios/App/App/Info.plist
cp -a /tmp/webtun-ios-custom/App/App/PrivacyInfo.xcprivacy ios/App/App/PrivacyInfo.xcprivacy
rm -rf /tmp/webtun-ios-custom
```

> **Note for Xcode:** After restoring the files, open `mobile/ios/App/App.xcworkspace` in Xcode once to verify `WebTunBridge.swift`, `WebTunViewController.swift`, and `PrivacyInfo.xcprivacy` are included in the `App` target's build phases and that the initial storyboard/window does not override `AppDelegate`'s `WebTunViewController` root controller.

### Generate Icons/Splash & Sync

```bash
cd mobile
npm run assets
npx @capacitor/assets generate
npm run cap:sync
npm run check
```

Commit `mobile/android/`, `mobile/ios/`, and `mobile/package-lock.json` (ensure `local.properties`, keystores, `.p12`, `.mobileprovision`, and `AuthKey_*.p8` stay git-ignored).

## 3. Local Debug Builds

### Android Debug APK

```bash
cd mobile/android
./gradlew assembleDebug
```

Output: `mobile/android/app/build/outputs/apk/debug/app-debug.apk`.

To test Play Store HTTPS-only behavior locally:

```bash
WEBTUN_STORE_BUILD=true ./gradlew assembleDebug
```

### iOS Simulator / Device Build

Open `mobile/ios/App/App.xcworkspace` in Xcode and run the `App` scheme, or build unsigned for the simulator:

```bash
xcodebuild -workspace mobile/ios/App/App.xcworkspace \
  -scheme App -configuration Debug -sdk iphonesimulator \
  -destination 'generic/platform=iOS Simulator' \
  CODE_SIGNING_ALLOWED=NO build
```

## 4. Device Smoke-Test Checklist

- [ ] Add a server manually (HTTPS) and probe status (online/latency).
- [ ] Pair via QR code (`webtun://connect?url=...&name=...`) from **Settings → Mobile** on a WebTun server.
- [ ] Confirm plain `http://` remote servers are blocked on Android Play Store builds (`STORE_BUILD=true`).
- [ ] Switch between two saved servers and return via **Back to Host Launcher**.
- [ ] Verify the `/?newTerm=1` app shortcut opens a fresh terminal tab.
- [ ] Test biometric / device credential lock grace timer (both Unlock and Cancel — verify Cancel returns cleanly to the Host Launcher without re-prompting).
- [ ] Download a file and cancel a download mid-transfer; verify progress updates.
- [ ] Export a one-time SSH key: test both **Continue** (share sheet opens) and **Cancel** (`"Key download cancelled"` toast, no false success).
- [ ] Verify external links and `mailto:` links open outside the WebView.
- [ ] Confirm **Keep screen awake** uses the native screen flag cleanly.

## 5. GitHub Actions CI & Signing Secrets

Push your changes and confirm `.github/workflows/mobile-check.yml` passes. Add the `build-ios` label to a pull request to run the macOS simulator build check.

Add these repository secrets before running signed releases with `.github/workflows/mobile-build.yml`:

### Android Signing
- `ANDROID_KEYSTORE_BASE64` — base64-encoded release `.jks` keystore
- `ANDROID_KEYSTORE_PASSWORD`
- `ANDROID_KEY_ALIAS`
- `ANDROID_KEY_PASSWORD`

### iOS Signing
- `IOS_DIST_CERT_P12_BASE64` — base64-encoded Apple Distribution `.p12`
- `IOS_DIST_CERT_PASSWORD`
- `IOS_PROVISION_PROFILE_BASE64` — base64-encoded App Store provisioning profile
- `APPLE_TEAM_ID`

### Optional Store Upload (Fastlane)
- **Google Play (`mobile/android/fastlane`):** `bundle exec fastlane internal` (requires Play service account JSON configured for `upload_to_play_store`).
- **TestFlight (`mobile/ios/fastlane`):** `bundle exec fastlane beta` with `APP_STORE_CONNECT_KEY_ID`, `APP_STORE_CONNECT_ISSUER_ID`, and `APP_STORE_CONNECT_PRIVATE_KEY_P8`.

## 6. Releasing

- Trigger `.github/workflows/mobile-build.yml` manually (`workflow_dispatch`) or push a `v*` tag to build signed artifacts (`webtun-v<version>-android.apk`, `.aab`, `webtun-v<version>-ios.ipa`).
- On `workflow_dispatch`, set `publish_release: true` only when you want the mobile workflow to attach assets directly to the GitHub Release (kept opt-in to avoid racing desktop `build.yml` on `v*` tags).
- Upload the `.aab` to Google Play Internal Testing and the `.ipa` to TestFlight for store review.
