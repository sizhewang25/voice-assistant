# voice_assistant (mobile)

Minimal shared Flutter chat UI scaffold for `voice-assistant`, stacked atop the repository's engineering baseline.

## Status

- **Offline / no-backend only:** There is no brain server, no HTTP client, no live model provider, no fake assistant replies, no audio/voice, and no tools.
- Sending a valid local message appends it to bounded in-memory history and visibly displays `Model provider not configured` (`auth_not_configured`).
- Generated `android/` (Kotlin) and `ios/` (Swift) projects are preserved without custom native adaptation yet.
- `mobile/pubspec.lock` is not generated yet because the scaffold was created with `--no-pub`.
- No IDE, Gradle, Xcode, CocoaPods, or device validation has been run for this slice.

## Commands

Replace `<tooling-dir>` with your pinned Flutter `3.50.3` tooling directory outside the home directory (commit `493b58a7f990b9f69491a0116208c713946ece77`). See [../docs/development.md](../docs/development.md) for full details.

```bash
<tooling-dir>/flutter/bin/flutter pub get
<tooling-dir>/flutter/bin/dart format --output=none --set-exit-if-changed lib test
<tooling-dir>/flutter/bin/flutter analyze
<tooling-dir>/flutter/bin/flutter test
```
