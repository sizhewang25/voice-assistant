# Proposed Private Codex App-Server Bridge Design

> **Status: Design proposal only — not deployed and not runtime authorization.**
> The blanket no-CLI-chat policy in [SECURITY.md](../SECURITY.md) and [docs/protocol.md](protocol.md) **remains in force** until a separate reviewed runtime design explicitly revises it. This document is an exception proposal only for a future single-owner private integration. No new runtime `app-server` instance, real model call, or paid TTS call is authorized or has been tested, and no credential has been read or exported. Existing separate Mini `app-server` processes remain untouched.

## 1. Scope, Dependencies, and Verified Baseline

- **Mini stable `0.178.0` infrastructure evidence (read-only):** Coordinator infrastructure verified `--help` and managed ChatGPT login status read-only on Mini, and generated stable default and experimental protocol JSON schemas without launching a runtime `app-server` instance or performing inference. Existing separate `app-server` processes on Mini were left untouched and must **never** be reused or stopped; any future new app must own an isolated process, working directory (`cwd`), and channel.
- **Laptop alpha schema inspection (not stable proof):** Local laptop CLI version **`0.178.0-alpha.5`**, binary SHA-256 `3b5d27fa797887349bf144e55dfcd1529edb0aee72f073d0f0ec1afacc7a8b56`, had protocol JSON schemas generated offline without launching `app-server`. That alpha schema inspection is **NOT** proof of compatibility with the stable `0.178.0` binary.
- **Stable request required fields (from generated stable schema):**
  - `ThreadStart`: no required fields.
  - `TurnStart`: `input`, `threadId`.
  - `TurnInterrupt`: `threadId`, `turnId`.
- **Independent review scope:** This docs PR is independently reviewable against `main`. The **PR3 generic brain** server is a separate pending dependency for any future adapter implementation.
- **Prior baseline evidence:** Existing **Qwen** testing completed **rounds 1–8 passed**, **round 9 timed out**, and is **not 10-round accepted**. Further Qwen endurance/performance runs are frozen; the local-model path remains useful only as a bounded adapter and regression fixture.
- **Preferred interface:** Official documentation favors local stdio JSONL `app-server` over the coding-job SDK for custom clients ([app-server](https://learn.chatgpt.com/docs/app-server), [SDK](https://learn.chatgpt.com/docs/codex-sdk)). Online docs do not prove capabilities of the target binary; all method and field contracts below must be validated against the generated stable `0.178.0` default/experimental schemas.

## 2. Proposed Topology and Contract Preservation

```text
mobile client -> authenticated private brain (HTTP/SSE) -> local stdio codex app-server (chat domain)
                                                        -> separate action domain (future, gated)
                                                        -> NAS STT (separate future service)
                                                        -> server-side ElevenLabs TTS (later, optional)
```

- **Do not expose `app-server` to the mobile client** ([remote connection guidance](https://learn.chatgpt.com/docs/remote-connections)).
- **Preserve the existing Flutter/SSE contract** defined in [docs/protocol.md](protocol.md):
  - Client identifiers: `session_id`, `turn_id`, `event_id` (mapped to SSE `id:`).
  - SSE events: `turn.started`, `message.delta`, `heartbeat`, `turn.completed`, `turn.cancelled`, `turn.error`.
  - Bounded history, bounded input size, bounded replay buffer, `Last-Event-ID` reconnect deduplication, `replay_window_expired` handling, capacity limits, normalized sanitized errors, and explicit cancellation confirmation.
  - Flutter message list, visible errors/cancel states, and loopback USB development remain unchanged.

## 3. Native Thread/Turn Mapping and Local Resume Semantics

The current stateless `streamChat(messages)` abstraction must be extended for future adapter code because `app-server` owns persistent native threads:

| Brain concept | Protocol mapping (alpha-inspected; verify on stable `0.178.0`) | Rules |
| --- | --- | --- |
| `session_id` | Opaque native `threadId` | Bind 1:1 server-side; never expose raw JSON-RPC state. Send **only the new user input** on subsequent `turn/start` calls; never reappend full stored history. |
| `turn_id` | Native `turn.id` (from `turn/start` / notifications) | Deduplicate retried `(session_id, turn_id)` submissions in the brain so duplicate turns are never launched. |
| `event_id` | Brain-assigned monotonic sequence | Brain owns delivery, replay buffer, ordering, and idempotency; suppress duplicate upstream notifications only where native identity or terminal evidence supports it (`item/agentMessage/delta` lacks sequence IDs, so arbitrary deduplication is not guaranteed and equal-text deltas must be preserved). |
| Streaming text | `item/agentMessage/delta` | Map delta text into `message.delta`. Ignore non-text tool/reasoning deltas in chat output. |
| Turn end | `turn/completed` (`turn.status`) | `completed` -> `turn.completed`, `interrupted` -> `turn.cancelled`, `failed` -> `turn.error`. |
| Upstream errors | `error` notification (`willRetry`) | Treat `willRetry: true` as non-terminal (optionally emit `heartbeat`); finalize as `turn.error` only on terminal failure. |
| Cancellation | `turn/interrupt` (`threadId`, `turnId`) | Idempotent. Emit `turn.cancelled` only after confirmed interruption completion, never on optimistic cancel request alone. |

**Local resume and restart recovery:**

- Prefer `thread/resume` by `threadId` (not `history` or arbitrary filesystem `path`), using `excludeTurns: true` with paginated `thread/turns/list` and `thread/items/list` when resyncing metadata.
- On brain or child-process restart, recover state explicitly by inspecting the persisted thread/turn mapping. **Never** blind-restart a turn that may already have been accepted upstream.

## 4. Narrow Method Allowlist and Hard Denies

The mobile client interacts solely with bounded brain HTTP/SSE endpoints and **never** forwards raw JSON-RPC methods.

**Allowed adapter client methods (alpha-inspected; validate against stable `0.178.0`):**

- Handshake: `initialize`, client notification `initialized`.
- Chat thread/turn lifecycle: `thread/start` (stable `ThreadStart`: no required fields), `thread/resume`, `thread/read`, `thread/turns/list`, `thread/items/list`, `turn/start` (stable `TurnStart`: requires `input`, `threadId`), `turn/interrupt` (stable `TurnInterrupt`: requires `threadId`, `turnId`).
- Model discovery (server-side only): `model/list`.
- Local operator-only diagnostics (never forwarded to mobile): `account/read`, `account/rateLimits/read`.

**Consumed server notifications (internal, filtered before SSE):**

- `turn/started`, `item/agentMessage/delta`, `item/completed`, `turn/completed`, `error`, `thread/status/changed`, `account/rateLimits/updated` (sanitized internal quota tracking only).

**Explicitly denied from mobile forwarding:**

- Account/auth mutation or inspection: `account/*` (including login/logout, `account/gatewayOAuth/*`, usage/credits/emails, `account/read`).
- Config and provider mutation: `config/*`, `externalAgentConfig/*`, `modelProvider/*`, `experimentalFeature/*`, `permissionProfile/*`.
- Execution, shell, and history injection: `command/exec`, `command/exec/write`, `command/exec/terminate`, `command/exec/resize`, `thread/shellCommand`, `thread/inject_items`, `thread/approveGuardianDeniedAction`, `windowsSandbox/*`.
- Filesystem, extensions, and feedback: `fs/*`, `mcpServer/*`, `plugin/*`, `marketplace/*`, `skills/*`, `hooks/*`, `app/*`, `feedback/*`, `fuzzyFileSearch`.

**Server-initiated requests (`ServerRequest`) in the chat domain — fail closed:**

- Reject/deny all approval, tool, user-input, elicitation, and token-refresh callbacks (`item/commandExecution/requestApproval`, `item/fileChange/requestApproval`, `item/tool/requestUserInput`, `mcpServer/elicitation/request`, `item/permissions/requestApproval`, `item/tool/call`, `account/chatgptAuthTokens/refresh`, `applyPatchApproval`, `execCommandApproval`).

## 5. Authentication Boundary

- Use Codex-managed login and refresh locally on the private host ([authentication](https://learn.chatgpt.com/docs/auth)).
- **Never** read or export OAuth storage, enable external-token mode, fulfill `account/chatgptAuthTokens/refresh` with extracted credentials, or repurpose a subscription as a generic API key.
- On Mini, managed ChatGPT login status was verified read-only by coordinator infrastructure. Available models, quota limits, policy compatibility, and live conversation behavior remain **unverified**.
- Public source availability does not authorize operating the runtime as a public multi-user service.

## 6. Permission Domains and Unproven Tool-Free Claim

- **Separate permission domains and process isolation:** Chat and future actions must run in **separate, app-owned `app-server` processes, isolated working directories (`cwd`), channels, and configurations**. Existing separate Mini `app-server` processes must remain untouched and must **never** be reused or stopped. A conversational turn can never silently escalate a chat process into an action process.
- **Tool-free claim is UNPROVEN (for both `0.178.0-alpha.5` and stable `0.178.0`):**
  - `ThreadStartParams.sandbox` (`read-only`) and `TurnStartParams.sandboxPolicy` (`readOnly`, `networkAccess: false`) do **not** guarantee zero tools. A read-only filesystem sandbox still permits reads and may permit shell execution, and prompt instructions are not enforcement.
  - `disabledPluginIds: []` only clears the disabled-plugin list; it does **not** disable all plugins.
  - `dynamicTools: []` removes only extra dynamic tools, not built-in tools.
  - Experimental `environments: []` may disable environment access, but requires explicit experimental capability negotiation and runtime verification; it is **not** a proven no-tools switch.
  - A generic `config` object does **not** prove support for arbitrary feature keys. Do **not** invent tool-disable keys.
  - Setting approvals to `never` does **not** disable tools.
  - Complete disablement of shell/command execution, filesystem access, network/web search, MCP/apps/plugins, skills/hooks, image/sleep items, and delegated sub-agents (`subAgentActivity`) has **not** been proven against the stable `0.178.0` binary ([configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference)).
  - Do **not** ship a "no tools" claim until pinned configuration plus hostile-prompt and resumed-thread tests prove zero tool events or side effects.
- **Future action domain requirements:** Explicit task-scoped approval, allowed target/scope, budget, cancellation, isolated working directories, and persisted action receipts before announcing execution. Pending approval requests remain unresolved until an explicit decision; timeout or disconnect **never** approves. Any existing separate desktop executor remains untouched and separately authorized.

## 7. Deferred Audio Services

- **NAS STT:** Independent future service; out of scope for text-first adapter acceptance.
- **ElevenLabs TTS:** Later server-side streaming adapter with a bounded speech queue ([official streaming endpoint](https://elevenlabs.io/docs/api-reference/text-to-speech/stream)). Text remains authoritative; playback interruption is distinct from cancelling an agent turn.
- **Unresolved before any paid call:** API credential availability, `voice_id`, model/language, monthly and per-session budgets, max spoken characters, output codec, retention settings, and rate limits. No paid calls or credential acquisition have occurred.

## 8. Minimal Migration Sequence and Acceptance Gates

Each stage requires its own evidence; no later stage inherits text-stage acceptance.

1. **Preserve baseline:** Retain existing Qwen rounds 1–8 / round-9 timeout evidence and keep local-model tests as regression fixtures only.
2. **Policy revision PR (separate from this proposal):** Review and explicitly update the blanket no-CLI-chat restriction in [SECURITY.md](../SECURITY.md) and [docs/protocol.md](protocol.md) to allow only this bounded private single-owner integration. No runtime switch in this step.
3. **Offline adapter implementation (depends on PR3 generic brain):** Implement the version-pinned stdio supervisor, strict JSON schema validation (targeting stable `0.178.0` default/experimental schemas), method allowlist/deny firewall, thread/turn mapper, and simulated protocol fixtures.
   - **Offline minimum protocol acceptance (independently acceptable via fixtures; no cloud call or live `app-server` required):** split/partial JSONL frames; duplicate notifications; lost acknowledgments; `willRetry` vs terminal `error`; confirmed `turn/interrupt` completion (`threadId`, `turnId`); child process crash and explicit non-blind restart recovery; quota/rate-limit error normalization; rejection of disallowed RPC methods and all chat-domain `ServerRequest` callbacks.
   - Full runtime and tool-boundary validation is a **later gate**, not an unlimited blocker to completing offline minimum protocol transport work.
4. **Live private text acceptance and runtime/tool-boundary gate (separate authorization):** No runtime instance, real model call, or paid TTS call is authorized or tested today. Only after policy revision, an isolated app-owned process/`cwd`/channel (leaving all existing Mini processes untouched), and full runtime/tool-boundary verification (hostile-prompt and resumed-thread tool-free tests, plus explicit experimental negotiation/runtime verification if `environments: []` is evaluated), run a short private text test followed by multi-turn, cancel, and reconnect validation from the mobile client. Measure latency and usage; do not promise unlimited quota or latency targets beforehand.
5. **Later independently gated stages:** Deployment/auth hardening, NAS STT, ElevenLabs TTS (after budget/credential/`voice_id` resolution), and scoped action/desktop execution.

## Provenance

Drafted as a concise design proposal grounded in coordinator infrastructure evidence for Mini stable `0.178.0` (read-only `--help` and managed ChatGPT login status, plus default/experimental schema generation without runtime startup or inference) and separate laptop local `0.178.0-alpha.5` schema inspection (not proof of stable binary compatibility). No runtime instance, real model call, or paid TTS call is authorized or tested, existing Mini processes remain untouched, and no credentials, private URLs, device identifiers, account data, local paths, or authentication logs are included.
