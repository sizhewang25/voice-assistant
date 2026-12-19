# Security Policy

## Current Scope

This repository currently holds only the initial engineering baseline (documentation, `.gitignore`, license, and baseline CI). No mobile application code, brain server code, dependencies, or live model integrations exist yet.

## Credential and Authorization Boundaries

- **Server-only credentials:** Future model provider API keys, tokens, and service credentials must reside solely on the future brain server. Never embed credentials in Flutter, Kotlin, or Swift client code, mobile app bundles, build scripts, or committed configuration files.
- **Model provider authorization:** Model provider access is currently **awaiting authorization**. Programming OAuth credentials are **not** chat API authorization and must not be reused or assumed valid for chat requests.
- **No desktop or CLI tools for chat:** Chat requests must never be routed through local desktop apps or CLI tools.
- **No sensitive repository data:** Do not commit secrets, private keys, `.env` files (other than explicitly sanitized templates if introduced later), real account IDs, authentication logs, internal network addresses, or local machine paths.

## Transport and Local Development Defaults

- The future brain server must bind to `localhost` (`127.0.0.1`) by default.
- For physical Pixel testing during development, forward traffic over USB with `adb reverse` rather than binding the server to `0.0.0.0` or exposing it on a shared LAN.
- Any future non-local deployment is outside the current baseline and must define TLS, authentication, authorization, request size limits, and rate limiting before use.

## Runtime Safety Expectations (Planned)

As documented in [docs/protocol.md](docs/protocol.md):

- Enforce bounded conversation history and bounded replay buffers on the server.
- Return visible, sanitized error payloads to the client. Do not expose stack traces, secrets, internal addresses, or local filesystem paths in client-facing errors.
- Avoid silent fallbacks or fabricated model responses when authorization or upstream services are unavailable.

## CI and Supply Chain Hygiene

- [.github/workflows/baseline.yml](.github/workflows/baseline.yml) runs with read-only permissions (`contents: read`).
- External GitHub Actions must be pinned to full commit SHAs. Maintainers should verify and update pinned SHAs through pull requests.
- Baseline CI checks that common secret, build, dependency, and lock files are not accidentally committed during the baseline phase.

## Reporting a Vulnerability

If you discover a security issue or accidentally committed secret:

1. **Do not** open a public issue containing credentials, tokens, authentication logs, internal addresses, or exploit details.
2. Report the issue privately to the repository maintainers through a private security advisory channel once enabled on the repository host.
3. If any credential is exposed, treat it as compromised and rotate/revoke it immediately.

## Change Policy

All implementation and security changes must be submitted via pull request and reviewed before merging; never merge directly.
