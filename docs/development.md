# Development Guide

## Stack Relation and Current Status

This branch/slice is stacked directly atop the **initial engineering baseline**:

- **Base slice (engineering baseline):** repository documentation, `.gitignore`, `SECURITY.md`, planned brain server protocol ([docs/protocol.md](protocol.md)), and baseline CI.
- **This slice (BRR-80 minimal brain server + Flutter real text transport):**
  - Dependency-free Node 20 ESM `brain/` server with `node:test`:
    - `brain/package.json`: minimal no-build manifest (`start` and `test` scripts).
    - `brain/src/config.mjs`: loopback default `127.0.0.1:8080`, explicit `OLLAMA_BASE_URL` + `OLLAMA_MODEL` env requirement, TLS mandatory for remote providers (loopback HTTP allowed), per-request generation budgets (`think: false`, `options.num_predict: 128`, `options.num_ctx: 4096`) with bounded startup overrides (`OLLAMA_THINK`, `OLLAMA_NUM_PREDICT` `1..512`, `OLLAMA_NUM_CTX` `512..8192`), context bounds (`16` messages / `4000` chars), and separate deadline defaults (`60s` total, `10s` headers, `30s` first visible content, `15s` idle).
    - `brain/src/diagnostics.mjs`: deterministic last-complete-pairs request context bounder and strictly typed bounded telemetry sanitizer (no prompt text, thinking text, private URLs, or auth).
    - `brain/src/ollama_provider.mjs`: generic native Ollama `/api/chat` NDJSON streaming adapter sending per-request `think` and `options`, enforcing independent total/header/first-visible/idle timers that abort sockets, counting thinking length only, treating `done_reason: "length"` as `output_limit_exceeded` and empty visible output as `empty_output`, ignoring late data after abort, and emitting sanitized telemetry on success and failure. Unconfigured default returns explicit `auth_not_configured`.
    - `brain/src/store.mjs`: random opaque session IDs, TTL/max-session eviction, bounded last-complete-pairs request context with deterministic truncation metadata, immutable user/assistant messages committed only on successful completion, `output_limit_exceeded` (preserving partial text) and `empty_output` handling, session-global monotonic `event_id`, bounded replay buffer per turn, `turn_id` idempotency and `409` conflict checks, sanitized terminal telemetry and structured logs, and cancellation isolation.
    - `brain/src/http_server.mjs` and `brain/src/server.mjs`: exact HTTP API documented in [docs/protocol.md](protocol.md), strict cursor validation, body cap, HTTP timeouts, SSE reconnect without cancelling upstream, snapshot recovery, and structured JSON terminal log emission.
    - `brain/test/config_and_ollama.test.mjs`, `brain/test/server_and_protocol.test.mjs`, `brain/test/budgets_and_diagnostics.test.mjs`, `brain/test/codex_framing.test.mjs`, `brain/test/codex_bridge.test.mjs`, and `brain/test/codex_supervisor_and_provider.test.mjs`: unit, protocol, and fixture-based integration tests (deterministic providers and exact-identity fixture verifiers injected strictly in tests; see [docs/codex_supervisor.md](codex_supervisor.md)).
  - Dependency-free Flutter real text transport in `mobile/`:
    - `mobile/lib/transport/sse_parser.dart`: incremental bounded SSE frame parser.
    - `mobile/lib/transport/chat_transport.dart`: `dart:io` `HttpClient` transport targeting only the brain server (default `http://127.0.0.1:8080`), loopback-only HTTP validation, `Last-Event-ID` reconnect, cancel, snapshot recovery, and explicit offline errors.
    - `mobile/lib/models/chat_models.dart`, `mobile/lib/controllers/chat_controller.dart`, `mobile/lib/screens/chat_screen.dart`, `mobile/lib/main.dart`: assistant role, real connection/stream/error states, incremental delta append, event deduplication, bounded exponential reconnect, snapshot resync, cancellation isolation, and opt-in `--dart-define=BRAIN_ENABLED=true` / `BRAIN_BASE_URL=...` (default remains explicit offline mode).
    - `mobile/android/app/src/debug/AndroidManifest.xml` and `mobile/android/app/src/debug/res/xml/network_security_config.xml`: debug-only loopback cleartext config for USB `adb reverse` testing; release builds remain unchanged.
    - Tests retained and extended with `mobile/test/sse_parser_test.dart`, `mobile/test/http_transport_test.dart`, and `mobile/test/chat_transport_controller_test.dart`.
  - **Authorization and topology status:**
    - **No further live inference is permitted pending a separate topology decision.** The generic Ollama `/api/chat` adapter remains configurable via explicit env vars with no private hosts committed.
    - **No real Pixel acceptance test has been executed yet.**
    - **Authoring boundary:** All edits in this BRR-80 slice were written via file tools only; shell tests (`node --test`, `pub get`, `dart format`, `flutter analyze`, `flutter test`, and device builds) must be run by the coordinator / CI.

## Branch and PR Workflow

- Work on a feature branch stacked on the engineering baseline.
- Submit **all** implementation changes through a **pull request**.
- **Never merge** directly or push unreviewed changes to the default branch.
- Keep pull requests small and scoped to a single milestone.
- Do not commit real account IDs, authentication logs, internal addresses, or local machine paths.
- Before pushing to a shared remote, inspect `mobile/ios/Runner.xcodeproj/project.pbxproj` and strip any machine-local `DEVELOPMENT_TEAM` signing identifier generated by `flutter create`.

## Baseline Validation

The checks below match [.github/workflows/baseline.yml](../.github/workflows/baseline.yml). Run them with `bash` from the repository root. Because they inspect `git ls-files`, stage new files before running them locally if you want uncommitted additions included.

### 1. Required baseline and mobile scaffold files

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
  ".github/workflows/brain.yml"
  ".github/workflows/flutter.yml"
  "brain/package.json"
  "brain/src/server.mjs"
  "mobile/pubspec.yaml"
  "mobile/analysis_options.yaml"
  "mobile/lib/main.dart"
  "mobile/test/widget_test.dart"
)
failed=0
for file in "${required[@]}"; do
  if [ ! -s "$file" ]; then
    echo "Missing or empty required file: $file"
    failed=1
  fi
done
exit "$failed"
'
```

### 2. Scoped whitespace, line endings, tabs, and trailing newlines

Binary generated resources and tool-managed native wrapper/project files (where tabs or CRLF are upstream format) are excluded from text grepping. All documentation, workflows, `mobile/lib/`, `mobile/test/`, `mobile/pubspec.yaml`, and `mobile/analysis_options.yaml` remain strictly checked.

```bash
bash -euo pipefail -c '
cr="$(printf "\r")"
tab="$(printf "\t")"
failed=0
while IFS= read -r -d "" file; do
  if [ ! -f "$file" ]; then
    continue
  fi
  case "$file" in
    *.png|*.jpg|*.jpeg|*.gif|*.webp|*.ico|*.jar|*.ttf|*.otf|*.pdf|*.car|*.icns|*.zip|*.gz)
      continue
      ;;
    mobile/android/gradlew|mobile/android/gradlew.bat|mobile/android/gradle/wrapper/*)
      continue
      ;;
    mobile/ios/Runner.xcodeproj/*|mobile/ios/Runner.xcworkspace/*|mobile/ios/Runner/Base.lproj/*|mobile/ios/Runner/Assets.xcassets/*|mobile/ios/Runner/Info.plist|mobile/ios/Flutter/*)
      continue
      ;;
  esac
  if [ -s "$file" ] && ! LC_ALL=C grep -Iq . "$file"; then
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

### 3. Secret, build, dependency, and lockfile policy

`mobile/pubspec.yaml`, `mobile/pubspec.lock`, and `brain/package.json` are intentionally permitted. Any other dependency manifest or lockfile, forbidden build directory, binary artifact, or secret file fails the check.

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
    pubspec.yaml|pubspec.lock)
      case "$file" in
        mobile/pubspec.yaml|mobile/pubspec.lock)
          ;;
        *)
          echo "Unexpected Flutter manifest or lockfile outside mobile/: $file"
          failed=1
          ;;
      esac
      ;;
    package.json)
      case "$file" in
        brain/package.json)
          ;;
        *)
          echo "Unexpected package.json outside brain/: $file"
          failed=1
          ;;
      esac
      ;;
    package-lock.json|yarn.lock|pnpm-lock.yaml|Pipfile.lock|poetry.lock|uv.lock|Cargo.lock|Podfile.lock|Gemfile.lock)
      echo "Unexpected dependency or lockfile: $file"
      failed=1
      ;;
  esac
done < <(git ls-files -z)
exit "$failed"
'
```

## CI Workflows

- [.github/workflows/baseline.yml](../.github/workflows/baseline.yml) runs on `pull_request` and `push` with `permissions: contents: read` and SHA-pinned `actions/checkout`.
- [.github/workflows/brain.yml](../.github/workflows/brain.yml) runs on `pull_request` and `push` with `permissions: contents: read`, SHA-pinned `actions/checkout`, ensures Node 20, and runs `node --test brain/test/*.test.mjs`.
- [.github/workflows/flutter.yml](../.github/workflows/flutter.yml) runs on `pull_request` and `push` with `permissions: contents: read`, SHA-pinned `actions/checkout`, official `git clone --depth 1 --branch 3.50.3 https://github.com/flutter/flutter.git`, exact commit assertion `493b58a7f990b9f69491a0116208c713946ece77`, then `pub get`, `analyze`, and `test` inside `mobile/`.

## Flutter SDK Setup

The repository targets a fixed Flutter SDK release:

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

`git rev-parse HEAD` must output `493b58a7f990b9f69491a0116208c713946ece77`, and `bin/flutter --version` should report Flutter `3.50.3` and Dart `3.14.3`.

## Run, Test, and Build Instructions

### Brain server (`brain/`, Node 20 ESM, no build step)

Run tests from repository root (matches CI):

```bash
node --test brain/test/*.test.mjs
```

Or via `brain/package.json`:

```bash
cd brain
npm test
```

Start in default unconfigured mode (`http://127.0.0.1:8080`, returns explicit `auth_not_configured`):

```bash
cd brain
npm start
# or directly: node src/server.mjs
```

The server enforces a global `maxConcurrentTurns` cap defaulting to `1` (no queue; rejects additional unique turns before side effects with retryable `429 rate_limited`, while idempotent same-turn retries still succeed). Active slots are released on completion, error, cancellation, and session expiry/eviction. Only explicit startup env `MAX_CONCURRENT_TURNS` may override it within the capped safe range `1..4`.

Per-request Ollama generation payloads default to `think: false`, `options.num_predict: 128`, and `options.num_ctx: 4096` (optional bounded startup env overrides `OLLAMA_THINK` `"true"|"false"`, `OLLAMA_NUM_PREDICT` `1..512`, `OLLAMA_NUM_CTX` `512..8192`). Request context is bounded to the last complete `(user, assistant)` pairs within `16` messages / `4000` chars including the current input, with separate `60s` total, `10s` header, `30s` first-visible-content, and `15s` idle deadlines. No real 10-round acceptance claim is made for these budgets.

No further live inference is permitted pending a separate topology decision. The generic Ollama adapter remains explicitly configurable only via server env vars (`https://` mandatory for remote hosts; `http://` allowed only for loopback):

```bash
cd brain
OLLAMA_BASE_URL=http://127.0.0.1:11434 OLLAMA_MODEL=<authorized-model> node src/server.mjs
```

### Flutter client (`mobile/`)

Replace `<tooling-dir>` with your tooling directory outside the home directory. Run commands from `mobile/`:

### Resolve dependencies, analyze, format check, and test

```bash
cd mobile
<tooling-dir>/flutter/bin/flutter pub get
<tooling-dir>/flutter/bin/dart format --output=none --set-exit-if-changed lib test
<tooling-dir>/flutter/bin/flutter analyze
<tooling-dir>/flutter/bin/flutter test
```

Running `flutter pub get` will generate `mobile/pubspec.lock`, which is intentionally allowed by baseline CI.

### Build (requires platform toolchains)

Android (debug APK — requires Java 17–25 compatible with Gradle 9.5.0, Android SDK `cmdline-tools`, and accepted Android licenses):

```bash
cd mobile
<tooling-dir>/flutter/bin/flutter build apk --debug
```

iOS (simulator build — requires macOS with Xcode; CocoaPods if native plugins are added later):

```bash
cd mobile
<tooling-dir>/flutter/bin/flutter build ios --simulator --no-codesign
```

### Run on a device or simulator (no real Pixel acceptance yet)

Default offline mode (no backend contacted, sends fail visibly with `auth_not_configured`):

```bash
cd mobile
<tooling-dir>/flutter/bin/flutter devices
<tooling-dir>/flutter/bin/flutter run
```

Loopback brain server mode over USB (`adb reverse` required for physical Pixel; Android cleartext for `127.0.0.1`/`localhost` is enabled in debug builds only):

```bash
adb devices
adb reverse tcp:8080 tcp:8080
cd mobile
<tooling-dir>/flutter/bin/flutter run --dart-define=BRAIN_ENABLED=true
```

You can optionally pass `--dart-define=BRAIN_BASE_URL=http://127.0.0.1:8080` (plain `http://` is rejected for non-loopback hosts). User model provider authorization is still pending, so running against an unconfigured brain server displays explicit `auth_not_configured` errors instead of fabricated replies.

### Known Toolchain Notes

- **Java / Gradle compatibility:** `flutter create` warned that the local Java version may conflict with Gradle `9.5.0` (compatible range: Java `17` through `25`). Either configure a compatible JDK via `flutter config --jdk-dir=<JDK_DIRECTORY>` or adjust the Gradle wrapper version when starting Android builds.
- **Prior `flutter doctor` snapshot (from baseline setup, not re-run here):** Pixel 6 Pro (Android 14, API 34) reachable; Android SDK `cmdline-tools` missing and licenses unknown; Xcode installed and CocoaPods missing.
- **IDE and device validation boundary:** Neither Android Studio Gradle sync, Xcode build/signing, nor Pixel/iOS runtime validation has been executed for this slice.

## Next Steps (Provider Authorization Pending)

1. Obtain explicit user authorization before configuring `OLLAMA_BASE_URL` and `OLLAMA_MODEL` on the brain server (programming OAuth is **not** chat API authorization, and no desktop/CLI chat tools may be used).
2. Run Node 20 tests (`node --test brain/test/*.test.mjs`) and Flutter checks (`pub get`, `dart format`, `flutter analyze`, `flutter test`).
3. Complete physical Pixel USB acceptance testing via `adb reverse tcp:8080 tcp:8080` and `--dart-define=BRAIN_ENABLED=true` covering streaming, cancellation, reconnect deduplication, snapshot recovery, and visible errors before starting voice work.

## Provenance

This guide was updated by **Gemini via Antigravity** atop the initial engineering baseline, with no authentication logs included.
