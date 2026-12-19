# voice-assistant

> **Status: Local Flutter chat UI slice stacked atop engineering baseline (no backend or model yet).**
> This repository contains the engineering baseline documentation/hygiene plus the scaffolded `mobile/` Flutter project (generated Android Kotlin and iOS Swift native projects and a minimal offline chat UI with unit/widget tests). There is **no brain server, no HTTP client, no live model integration, no fake assistant replies, no audio/voice, and no tools yet**.

## Overview

`voice-assistant` is a planned cross-platform assistant client built with a shared **Flutter** UI for Android and iOS (`mobile/`), with generated **Kotlin** (Android) and **Swift** (iOS) native projects preserved without custom native adaptation yet.

Delivery order:

1. **Engineering baseline (base slice):** documentation, `.gitignore`, `SECURITY.md`, planned protocol contract, and baseline CI.
2. **Local Flutter chat UI (this stacked slice):** `mobile/` scaffold (`android/` Kotlin, `ios/` Swift), immutable message/state models, injectable `ChatController`, shared chat screen with honest `Model provider not configured` (`auth_not_configured`) error handling, controller/widget tests, updated baseline CI, and pinned Flutter CI.
3. **Text-first brain server and Pixel integration (future slice):** local `127.0.0.1` backend mediating authorized model requests via the contract in [docs/protocol.md](docs/protocol.md).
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
| [docs/protocol.md](docs/protocol.md) | Planned minimal brain server protocol contract (not yet implemented). |
| [mobile/](mobile/) | Flutter app scaffold (`lib/`, `test/`, generated `android/` Kotlin and `ios/` Swift projects). |
| [.github/workflows/baseline.yml](.github/workflows/baseline.yml) | Baseline CI validating required files, scoped whitespace/newline hygiene, and secret/build/lockfile policy. |
| [.github/workflows/flutter.yml](.github/workflows/flutter.yml) | Flutter CI cloning pinned tag `3.50.3`, asserting commit `493b58a7f990b9f69491a0116208c713946ece77`, and running `pub get`, `analyze`, and `test`. |

## Contribution Workflow

- All implementation changes must go through a **pull request** from a feature branch stacked cleanly atop its base branch.
- **Never merge** directly or push unreviewed changes to the default branch.
- Keep pull requests small and focused on the current milestone.

## Provenance

This repository slice was generated by **Gemini via Antigravity** atop the initial engineering baseline. No authentication logs are included in this repository.
