# voice-assistant

> **Status: BRR-80 minimal Node 20 brain server (`brain/`) and Flutter real text transport (`mobile/`) implemented with per-request upstream generation budgets (`think: false`, `num_predict: 128`, `num_ctx: 4096`), bounded context (`16` messages / `4000` chars), separate upstream deadlines (`60s` total / `10s` headers / `30s` first visible / `15s` idle), and sanitized diagnostics. No real 10-round acceptance claim is made (prior serial Pixel rounds 1-8 worked; round 9 hit the 60s total deadline), and no live calls were made for this update.**
> Without explicit `OLLAMA_BASE_URL` and `OLLAMA_MODEL` environment variables on `brain/`, requests fail visibly with `auth_not_configured`. The server defaults to global `maxConcurrentTurns: 1` (no queue, retryable `429 rate_limited` when busy). No desktop/CLI chat tools, provider credentials in the app, or voice features exist.

## Overview

`voice-assistant` is a planned cross-platform assistant client built with a shared **Flutter** UI for Android and iOS (`mobile/`), with generated **Kotlin** (Android) and **Swift** (iOS) native projects preserved without custom native adaptation yet.

Delivery order:

1. **Engineering baseline (base slice):** documentation, `.gitignore`, `SECURITY.md`, planned protocol contract, and baseline CI.
2. **Local Flutter chat UI (this stacked slice):** `mobile/` scaffold (`android/` Kotlin, `ios/` Swift), immutable message/state models, injectable `ChatController`, shared chat screen with honest `Model provider not configured` (`auth_not_configured`) error handling, controller/widget tests, updated baseline CI, and pinned Flutter CI.
3. **BRR-80 minimal brain server and Flutter text transport (current slice):** dependency-free Node 20 ESM `brain/` server (`127.0.0.1:8080`) with generic native Ollama `/api/chat` NDJSON adapter (unconfigured by default), bounded sessions/history/replay, SSE reconnect and snapshot recovery, and `dart:io` Flutter transport with debug-only Android loopback cleartext. Model provider authorization is pending; no real Pixel acceptance yet.
4. **Voice later:** audio capture/playback added only after text-first streaming, cancellation, reconnect deduplication, and error handling work reliably.

## Current Constraints and Authorization Status

- **No working model or backend yet:** Model provider integration is **awaiting authorization**. Sending a message in `mobile/` stores only the local user message in bounded in-memory history and visibly displays `Model provider not configured` (`auth_not_configured`). No HTTP requests are sent, and no assistant replies are simulated.
- **Authorization boundary:** Programming OAuth credentials are **not** chat API authorization.
- **No desktop/CLI chat tools:** The client and future brain server must not shell out to or wrap desktop or CLI tools to perform chat inference.
- **Server-only credentials:** Provider credentials must live exclusively on the future brain server, never inside mobile client code or this repository.
- **Local-first networking default:** The future brain server defaults to `localhost` (`127.0.0.1`). Physical Pixel testing will use `adb reverse` over USB instead of exposing the server to a LAN or public network.
- **Sanitized repository:** Do not commit real account IDs, authentication logs, internal addresses, or local machine paths.

## Flutter SDK and Validation Status

- **Pinned SDK:** Fixed **Flutter 3.50.3** (**Dart 3.14.3**), official Flutter git tag `3.50.3`, commit `493b58a7f990b9f69491a0116208c713946ece77`.
- **Installation policy:** Installed in a user-chosen tooling directory outside the home directory, invoked via explicit `bin/flutter` with **no global shell configuration**. See [docs/development.md](docs/development.md#flutter-sdk-setup) for reproducible installation steps.
- **Lockfile note:** The scaffold was created with `--no-pub`, so `mobile/pubspec.lock` is not yet generated. Baseline CI allows both `mobile/pubspec.yaml` and `mobile/pubspec.lock`.
- **Validation boundary:** No `pub get`, `analyze`, `test`, Android Studio Gradle sync, CocoaPods, Xcode build, or Pixel device validation was run during generation of this slice. Note also that `flutter create` warned of a possible Java/Gradle version mismatch with the generated default Gradle 9.5.0 wrapper (requiring Java 17–25 or adjusting Gradle). Review the generated iOS project signing team setting before pushing to a shared remote.

## Repository Layout

| Path | Purpose |
| --- | --- |
| [LICENSE](LICENSE) | MIT License (`2026 voice-assistant contributors`). |
| [README.md](README.md) | Project overview, stack relation, current status, and links. |
| [.gitignore](.gitignore) | Ignore rules for secrets, Flutter/Dart, Android/Kotlin, iOS/Swift, and IDE/OS artifacts. |
| [SECURITY.md](SECURITY.md) | Security expectations, credential boundaries, and reporting guidance. |
| [docs/development.md](docs/development.md) | PR workflow, baseline and Flutter CI details, SDK setup, and precise run/build/test commands. |
| [docs/protocol.md](docs/protocol.md) | Implemented BRR-80 brain server HTTP/SSE protocol, bounds, and error codes. |
| [brain/](brain/) | Dependency-free Node 20 ESM minimal brain server (`package.json`, `src/`, `test/`). |
| [mobile/](mobile/) | Flutter app (`lib/` with `dart:io` transport & UI, `test/`, preserved `android/` and `ios/` projects). |
| [.github/workflows/baseline.yml](.github/workflows/baseline.yml) | Baseline CI validating required files, scoped whitespace/newline hygiene, and secret/build/lockfile policy (allows `brain/package.json`). |
| [.github/workflows/brain.yml](.github/workflows/brain.yml) | Brain CI running `node --test brain/test/*.test.mjs` on Node 20. |
| [.github/workflows/flutter.yml](.github/workflows/flutter.yml) | Flutter CI cloning pinned tag `3.50.3`, asserting commit `493b58a7f990b9f69491a0116208c713946ece77`, and running `pub get`, `analyze`, and `test`. |

## Contribution Workflow

- All implementation changes must go through a **pull request** from a feature branch stacked cleanly atop its base branch.
- **Never merge** directly or push unreviewed changes to the default branch.
- Keep pull requests small and focused on the current milestone.

## Provenance

This repository slice was generated by **Gemini via Antigravity** atop the initial engineering baseline. No authentication logs are included in this repository.
