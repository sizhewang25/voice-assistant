# Security Policy

## Current Scope

This repository currently holds the engineering baseline plus the offline `mobile/` Flutter chat UI slice (generated Android Kotlin and iOS Swift projects, immutable local state, and unit/widget tests). No brain server code, HTTP client, live model provider, audio/voice pipeline, tools, or provider credentials exist yet.

## Credential and Authorization Boundaries

- **Server-only credentials:** Future model provider API keys, tokens, and service credentials must reside solely on the future brain server. Never embed credentials in Flutter, Kotlin, or Swift client code, mobile app bundles, build scripts, or committed configuration files.
- **Model provider authorization:** Model provider access is currently **awaiting authorization**. Programming OAuth credentials are **not** chat API authorization and must not be reused or assumed valid for chat requests.
- **No desktop or CLI tools for chat:** Chat requests must never be routed through local desktop apps or CLI tools.
- **No sensitive repository data:** Do not commit secrets, private keys, `.env` files (other than explicitly sanitized templates if introduced later), real account IDs, authentication logs, internal network addresses, or local machine paths.
- **Native signing hygiene:** Keep local signing configurations (such as Xcode development team identifiers or Android `key.properties` / keystores) out of shared commits. Inspect generated `mobile/ios/Runner.xcodeproj/project.pbxproj` before pushing.

## Transport and Local Development Defaults

- The future brain server must bind to `localhost` (`127.0.0.1`) by default.
- For physical Pixel testing during development, forward traffic over USB with `adb reverse` rather than binding the server to `0.0.0.0` or exposing it on a shared LAN.
- Any future non-local deployment is outside the current baseline and must define TLS, authentication, authorization, request size limits, and rate limiting before use.

## Runtime Safety Expectations

As implemented locally in `mobile/` and planned server-side in [docs/protocol.md](docs/protocol.md):

- Enforce bounded conversation history and bounded input length (and bounded replay buffers once the server exists).
- Surface visible, sanitized errors (currently `auth_not_configured` / `Model provider not configured` on send). Do not expose stack traces, secrets, internal addresses, or local filesystem paths in client-facing errors.
- Avoid silent fallbacks or fabricated model responses when authorization or upstream services are unavailable.

## CI and Supply Chain Hygiene

- [.github/workflows/baseline.yml](.github/workflows/baseline.yml) and [.github/workflows/flutter.yml](.github/workflows/flutter.yml) run with read-only permissions (`contents: read`).
- External GitHub Actions must be pinned to full commit SHAs. Maintainers should verify and update pinned SHAs through pull requests.
- Flutter CI installs Flutter directly from the official git repository tag `3.50.3` and asserts exact commit `493b58a7f990b9f69491a0116208c713946ece77` before running `pub get`, `analyze`, and `test`.
- Baseline CI checks required files, scoped whitespace/newline hygiene (excluding binary and tool-managed native project assets), forbidden secret/build artifacts, and only permits `mobile/pubspec.yaml` and `mobile/pubspec.lock`.

## Reporting a Vulnerability

If you discover a security issue or accidentally committed secret:

1. **Do not** open a public issue containing credentials, tokens, authentication logs, internal addresses, or exploit details.
2. Report the issue privately to the repository maintainers through a private security advisory channel once enabled on the repository host.
3. If any credential is exposed, treat it as compromised and rotate/revoke it immediately.

## Change Policy

All implementation and security changes must be submitted via pull request and reviewed before merging; never merge directly.
