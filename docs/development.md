# Development Guide

## Current Status

This repository is at the **initial engineering baseline** stage:

- Flutter SDK installation is pending.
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

## Future Validation (Not Yet Executable)

The steps below apply only **after** the Flutter SDK is installed and application/server code lands via future pull requests. They cannot be run against the current baseline.

### Flutter SDK and Shared UI

1. Install the Flutter SDK and verify the environment:
   ```bash
   flutter doctor
   ```
2. Once the Flutter scaffold exists, restore packages and run static checks and tests:
   ```bash
   flutter pub get
   dart format --output=none --set-exit-if-changed .
   flutter analyze
   flutter test
   ```

### Pixel Device Validation (Text First, Voice Later)

1. Enable Developer Options and USB debugging on the physical Pixel device, then confirm connectivity:
   ```bash
   adb devices
   ```
2. Keep the future brain server bound to `localhost` (`127.0.0.1`) and reverse the port over USB (replace `<port>` with the configured server port):
   ```bash
   adb reverse tcp:<port> tcp:<port>
   ```
3. Run the text-first Flutter client on the Pixel (once implemented):
   ```bash
   flutter run
   ```
4. Validate protocol behavior before starting voice work:
   - multi-turn conversation within bounded history,
   - incremental streaming output,
   - cancellation of an in-flight turn,
   - reconnect deduplication without duplicate text,
   - visible error reporting (including `auth_not_configured` while authorization is pending).
5. Voice capture/playback validation is deferred until after the text-first Pixel flow passes.

### Android Studio and Native Projects

- **Android (Kotlin/Gradle):** Once `android/` exists, open it in Android Studio to verify Gradle sync, SDK/NDK configuration, and Kotlin compilation/unit tests.
- **iOS (Swift/Xcode):** Once `ios/` exists, open the workspace in Xcode on macOS to verify CocoaPods/SwiftPM resolution, signing setup (using local non-committed config), and Swift compilation/tests.
- **Model Provider Gate:** Real chat validation requires explicitly authorized server-side chat API credentials. Programming OAuth is not chat API authorization, and no desktop or CLI tools may be used for chat.

## Provenance

This baseline guide was generated by **Gemini via Antigravity**, with no authentication logs included.
