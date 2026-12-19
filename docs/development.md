# Development Guide

## Current Status

This repository is at the **initial engineering baseline** stage:

- Fixed Flutter SDK **3.50.3** (**Dart 3.14.3**) is independently verified from official Flutter git tag `3.50.3`, commit `493b58a7f990b9f69491a0116208c713946ece77`, installed in a user-chosen tooling directory outside the home directory (no global shell configuration).
- `bin/flutter doctor` verified a **Pixel 6 Pro (Android 14, API 34)** is reachable; Android SDK `cmdline-tools` is missing and Android licenses are unknown; Xcode is installed and CocoaPods is missing.
- SDK installation does **not** mean any project, build, or IDE setup is validated. The app scaffold remains a future separate PR.
- No Flutter, Kotlin, Swift, or brain server code exists yet.
- No dependencies or lockfiles are committed yet.
- Model provider integration is awaiting authorization (programming OAuth is **not** chat API authorization).
- Baseline CI validates only baseline documentation, whitespace/line-ending hygiene, and the absence of committed secret, build, dependency, and lock files.

## Branch and PR Workflow

- Work on a feature branch.
- Submit **all** implementation changes through a **pull request**.
- **Never merge** directly or push unreviewed changes to the default branch.
- Keep pull requests small and scoped to a single milestone.
- Do not commit real account IDs, authentication logs, internal addresses, or local machine paths.

## Baseline Validation

The commands below match [.github/workflows/baseline.yml](../.github/workflows/baseline.yml). Run them with `bash` from the repository root. Because the checks inspect `git ls-files`, stage new baseline files before running them locally if you want uncommitted additions included.

### 1. Required baseline files exist and are non-empty

```bash
bash -euo pipefail -c '
required=(
  "LICENSE"
  "README.md"
  ".gitignore"
  "SECURITY.md"
  "docs/development.md"
  "docs/protocol.md"
  ".github/workflows/baseline.yml"
)
failed=0
for file in "${required[@]}"; do
  if [ ! -s "$file" ]; then
    echo "Missing or empty required baseline file: $file"
    failed=1
  fi
done
exit "$failed"
'
```

### 2. Whitespace, line endings, tabs, and trailing newlines

```bash
bash -euo pipefail -c '
cr="$(printf "\r")"
tab="$(printf "\t")"
failed=0
while IFS= read -r -d "" file; do
  if [ ! -f "$file" ]; then
    continue
  fi
  if grep -n "[[:blank:]]$" "$file"; then
    echo "Trailing whitespace found in: $file"
    failed=1
  fi
  if LC_ALL=C grep -n "$cr" "$file"; then
    echo "CRLF line ending found in: $file"
    failed=1
  fi
  if grep -n "$tab" "$file"; then
    echo "Tab character found in: $file"
    failed=1
  fi
  if [ -s "$file" ] && [ -n "$(tail -c 1 "$file")" ]; then
    echo "Missing trailing newline in: $file"
    failed=1
  fi
done < <(git ls-files -z)
exit "$failed"
'
```

### 3. Absence of committed secret, build, dependency, and lock files

```bash
bash -euo pipefail -c '
failed=0
while IFS= read -r -d "" file; do
  base="${file##*/}"
  case "$file" in
    build/*|*/build/*|.dart_tool/*|*/.dart_tool/*|.gradle/*|*/.gradle/*|ios/Pods/*|*/ios/Pods/*|DerivedData/*|*/DerivedData/*)
      echo "Forbidden build path tracked: $file"
      failed=1
      ;;
  esac
  case "$base" in
    .env|.env.*)
      if [ "$base" != ".env.example" ]; then
        echo "Forbidden env file tracked: $file"
        failed=1
      fi
      ;;
    *.pem|*.key|*.p12|*.pfx|*.jks|*.keystore|key.properties|local.properties|google-services.json|GoogleService-Info.plist|*credentials*.json|*secret*.json|*.auth.json|oauth*.json|*.apk|*.aab|*.ipa|*.dSYM.zip)
      echo "Forbidden secret or build file tracked: $file"
      failed=1
      ;;
    pubspec.yaml|pubspec.lock|package.json|package-lock.json|yarn.lock|pnpm-lock.yaml|Pipfile.lock|poetry.lock|uv.lock|Cargo.lock|Podfile.lock|Gemfile.lock)
      echo "Unexpected dependency or lockfile in baseline: $file"
      failed=1
      ;;
  esac
done < <(git ls-files -z)
exit "$failed"
'
```

When a future PR intentionally introduces the Flutter app scaffold or brain server, update the dependency/lockfile check in [.github/workflows/baseline.yml](../.github/workflows/baseline.yml) and in this document as part of that PR.

## CI Workflow Notes

- [.github/workflows/baseline.yml](../.github/workflows/baseline.yml) runs on `pull_request` and `push` with `permissions: contents: read`.
- `actions/checkout` is pinned to a full commit SHA rather than a mutable tag. Maintainers should verify and update the pinned SHA during PR review (no network access was used when generating this baseline).
- The workflow checks only what exists today and does not install SDKs or claim that app or model tests pass.

## Flutter SDK Setup

The repository targets an independently verified fixed Flutter SDK release:

- **Flutter SDK:** `3.50.3`
- **Dart SDK:** `3.14.3`
- **Official git tag:** `3.50.3`
- **Commit:** `493b58a7f990b9f69491a0116208c713946ece77`
- **Location policy:** Install into a user-chosen tooling directory **outside the home directory** (do not commit machine-specific paths).
- **Shell policy:** Do **not** add global shell configuration (for example, do not modify shell startup files or global `PATH`). Invoke `bin/flutter` explicitly from the SDK directory.

### Reproducible Installation

Replace `<tooling-dir>` with your chosen tooling directory outside the home directory:

```bash
cd <tooling-dir>
git clone --depth 1 --branch 3.50.3 https://github.com/flutter/flutter.git
cd flutter
git rev-parse HEAD
bin/flutter --version
```

`git rev-parse HEAD` should output `493b58a7f990b9f69491a0116208c713946ece77`, and `bin/flutter --version` should report Flutter `3.50.3` and Dart `3.14.3`.

### Verified Doctor Status

Output from `bin/flutter doctor` verified the following environment state:

- **Device:** Pixel 6 Pro (Android 14, API 34) is reachable.
- **Android toolchain:** Android SDK `cmdline-tools` is missing; Android licenses are unknown.
- **iOS toolchain:** Xcode is installed; CocoaPods is missing.
- **Scope boundary:** Having the Flutter SDK installed and inspected by `bin/flutter doctor` does **not** validate a Flutter project, native build, or IDE configuration. The app scaffold remains a future separate PR.

## Future Validation (Not Yet Executable)

The fixed Flutter SDK is installed and verified, but the steps below apply only **after** application/server code lands via future pull requests and the remaining toolchain gaps are addressed. They cannot be run against the current baseline.

### Flutter SDK and Shared UI

1. Resolve remaining platform toolchain gaps reported by `bin/flutter doctor` (Android SDK `cmdline-tools`, Android licenses, and CocoaPods for iOS) as needed for the target platform.
2. Once the future app scaffold PR exists, restore packages and run static checks and tests using explicit SDK binaries (no global shell configuration; replace `<tooling-dir>` with your tooling directory outside the home directory):
   ```bash
   <tooling-dir>/flutter/bin/flutter pub get
   <tooling-dir>/flutter/bin/dart format --output=none --set-exit-if-changed .
   <tooling-dir>/flutter/bin/flutter analyze
   <tooling-dir>/flutter/bin/flutter test
   ```

### Pixel Device Validation (Text First, Voice Later)

1. `bin/flutter doctor` already verified a Pixel 6 Pro (Android 14, API 34) is reachable. When starting device testing, ensure Developer Options and USB debugging remain enabled and confirm connectivity:
   ```bash
   adb devices
   ```
2. Keep the future brain server bound to `localhost` (`127.0.0.1`) and reverse the port over USB (replace `<port>` with the configured server port):
   ```bash
   adb reverse tcp:<port> tcp:<port>
   ```
3. Run the text-first Flutter client on the Pixel (once implemented):
   ```bash
   <tooling-dir>/flutter/bin/flutter run
   ```
4. Validate protocol behavior before starting voice work:
   - multi-turn conversation within bounded history,
   - incremental streaming output,
   - cancellation of an in-flight turn,
   - reconnect deduplication without duplicate text,
   - visible error reporting (including `auth_not_configured` while authorization is pending).
5. Voice capture/playback validation is deferred until after the text-first Pixel flow passes.

### Android Studio and Native Projects

- **Android (Kotlin/Gradle):** Once `android/` exists (and Android SDK `cmdline-tools` / license gaps are resolved), open it in Android Studio to verify Gradle sync, SDK/NDK configuration, and Kotlin compilation/unit tests.
- **iOS (Swift/Xcode):** Once `ios/` exists (and CocoaPods is installed if required), open the workspace in Xcode on macOS to verify CocoaPods/SwiftPM resolution, signing setup (using local non-committed config), and Swift compilation/tests.
- **Validation boundary:** SDK installation and Xcode presence do not validate Android Studio, Gradle, or Xcode project configurations until the app scaffold lands in a future separate PR.
- **Model Provider Gate:** Real chat validation requires explicitly authorized server-side chat API credentials. Programming OAuth is not chat API authorization, and no desktop or CLI tools may be used for chat.

## Provenance

This baseline guide was generated by **Gemini via Antigravity**, with no authentication logs included.
