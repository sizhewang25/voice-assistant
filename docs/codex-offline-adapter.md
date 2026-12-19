# Codex Offline Stdio Protocol Bridge

> **Status: Isolated fixture-only offline module.** Not selectable via environment variables, not wired into `brain/src/server.mjs` or the provider registry, and not approved for live inference.

## Lineage and Scope

- **Base branch:** explicitly based on PR3 head `364638385683ce106828a4e2be76bee7008271b0`.
- **Independent design PR:** a separate docs PR4 design exists; this branch intentionally does not copy it and does not modify the existing blanket no-CLI policy.
- **No runtime changes:** existing server, store, Flutter client, policy, and PR3 files are untouched.
- **No process spawning:** `brain/src/codex/*.mjs` never imports `node:child_process`, never spawns binaries, has no default Codex path, exposes no real execution factory, and reads no environment variables.
- **Tests:** `brain/test/codex_*.test.mjs` run via the existing `node --test brain/test/*.test.mjs` workflow using in-memory mock `EventEmitter`/stdio transports only.

## Modules

- [`brain/src/codex/framing.mjs`](../brain/src/codex/framing.mjs) — bounded byte-level JSONL frame decoder (`maxLineBytes` enforced before UTF-8 decoding, split multi-byte UTF-8 and CRLF safe, strict UTF-8, rejects malformed JSON, non-object JSON, oversize frames, and partial final lines on `finish()`) plus bounded frame encoder.
- [`brain/src/codex/protocol.mjs`](../brain/src/codex/protocol.mjs) — strict outbound method allowlist (`initialize`, `initialized` notification, `thread/start`, `thread/resume`, `turn/start`, `turn/interrupt` only), typed param reconstruction (never spreads caller `config`, `cwd`, `policy`, or guessed no-tools switches), response/turn validators, sanitized error/quota/rate-limit normalizers, unsupported tool event classifier, and bounded server-initiated request denial builder.
- [`brain/src/codex/bridge.mjs`](../brain/src/codex/bridge.mjs) — `createCodexStdioBridge({ transport, clientInfo, limits, onEvent, clock })` requiring an injected process-like `EventEmitter` with `stdin.write` and `stdout` `EventEmitter`.

## Protocol Behavior

- **No arbitrary RPC:** no public `request`, `send`, or `sendRaw` method is exposed. Outbound `account/*`, `config/*`, `command/*`, and `thread/shellCommand` calls are never accepted.
- **Minimal params:**
  - `initialize`: `{ clientInfo: { name, version, title? } }` (no unverified capability flags).
  - `thread/start`: `{}`.
  - `thread/resume`: `{ threadId }`.
  - `turn/start`: `{ threadId, input: [{ type: 'text', text }] }` (new turn text only, never full history).
  - `turn/interrupt`: `{ threadId, turnId }`.
- **Server-initiated requests:** every server-initiated request (approvals, dynamic tool calls, user input, elicitation, auth token refresh, attestation, legacy approvals, or unknown methods) is denied with a bounded JSON-RPC error (`-32001`) without fulfilling tools, approvals, or token refresh.
- **Unsupported tool events:** tool/action item notifications (`commandExecution`, `fileChange`, `mcpToolCall`, `dynamicToolCall`, `collabAgentToolCall`, `subAgentActivity`, `webSearch`, `imageView`, `imageGeneration`, `functionCallOutput`, `sleep`, and related deltas) emit a distinct `codex.unsupported_tool_event` with `upstream_prevention_proven: false`.
- **Event mapping:** turn lifecycle events map to existing brain names (`turn.started`, `message.delta`, `turn.completed`, `turn.cancelled`, `turn.error`) with explicit normalized outcomes (`completed`, `cancelled`, `output_limit_exceeded`, `empty_output`, `timeout_idle`, `timeout_total`, `upstream_error`, `auth_not_configured`) and locally assigned monotonic `event_id` values. Bridge-only signals use `codex.*` event names.
- **Early notifications:** notifications arriving before the `turn/start` response are buffered per thread (bounded by count and bytes) and drained in arrival order once the native `turn.id` is received.
- **Retry and quota normalization:** `error` notifications with `willRetry: true` emit nonterminal `codex.turn_retry`; `willRetry: false` and failed `turn/completed` terminate with sanitized errors. Rate-limit, usage-limit, and spend-limit errors and `account/rateLimits/updated` notifications omit raw private messages, balances, plan names, and account IDs.
- **Idempotency and no blind replay:** maps client `sessionId` 1:1 to native `threadId` and client `turnId` to native `turnId`. In-flight `startSession`/`resumeSession` calls reserve session IDs, requested native resume IDs, and `maxSessions` capacity before awaiting; identical in-flight calls coalesce (`duplicate: true` for followers), conflicting calls reject with `409 turn_conflict` (or `503 rate_limited` at capacity), reservations release on failure/timeout/teardown, and registration atomically revalidates closed state, session ID, native thread ownership (even when returned `threadId` equals the requested ID), and capacity. Same `turnId` + same trimmed text returns the existing record without re-sending `turn/start`; different text throws `409 turn_conflict`. Uncertain turns (timeout, transport exit/error/close, invalid response) lock the thread against blind replay.
- **Output-limit occupancy and reconciliation:** when `item/agentMessage/delta` exceeds `maxAssistantChars`, the bridge emits the capped slice and immediate local `turn.error` (`outcome: 'output_limit_exceeded'`, `cancellation_unknown: true`), but preserves `session.active_turn_id` and sets `session.thread_uncertain = true` while sending `turn/interrupt`. Late deltas never grow or alter the reported output. Interrupt ACK alone does not unlock; interrupt failure, timeout, or transport loss retains the uncertain lock and emits `codex.interrupt_unconfirmed` (never silently swallowed). Only a validated native `turn/completed` with `completed`, `interrupted`, or `failed` status for the old turn reconciles (`codex.turn_reconciled`, no duplicate local terminal) and unlocks the session.
- **Interrupt confirmation:** a `turn/interrupt` ACK alone never confirms cancellation. `interruptTurn` waits for `turn/completed`: `interrupted` returns `cancelled`, a completed race returns honest `completed`, and ACK error, timeout, or process death returns `status: 'unknown'` with `cancellation_unknown: true`.
- **Teardown:** transport `exit`/`close`/`error` or `stdout` `end`/`close`/`error` fails all pending work, detaches listeners, never auto-restarts, and supports idempotent `dispose()`.

## Known Limitations and Unverified Gaps

1. **Alpha-vs-stable schema gap:** local fixtures were written against generated `0.178.0-alpha.5` schemas. Coordinator infra confirmed Mini stable `0.178.0` has no required fields on `ThreadStart`, `input`/`threadId` on `TurnStart`, and `threadId`/`turnId` on `TurnInterrupt`. Optional fields (such as `clientUserMessageId`, omitted here), response shapes, and notification payloads must still be compared against Mini stable `0.178.0` before any runtime wiring.
2. **Duplicate suppression without upstream sequence IDs:** `item/agentMessage/delta` has no sequence/offset ID in the alpha schema. Equal-text deltas are intentionally **not** deduplicated because repeated words are legitimate. Duplicate `turn/started` and terminal `turn/completed` are suppressed by turn identity, and tool item `item/started`/`item/completed` are suppressed by `item.id` (bounded set). Unknown duplicates lacking native IDs or sequence numbers cannot be guaranteed deduplicated.
3. **No-tools not proven:** actual schema/config does not prove tools are disabled upstream. Denying server-initiated requests and flagging unsupported tool events are defense-in-depth observations only, not upstream prevention.
4. **No live validation:** no app-server was started, no model was called, no managed ChatGPT login/auth status was verified, no Mini/Freefall processes were touched, and no action/audio/TTS deployment is included.

## Next Minimum Live Steps (Separately Authorized)

1. Decide and merge the independent policy/design update (PR4) before any runtime switch.
2. Capture and diff real stable `0.178.0` response and notification shapes against the alpha fixtures used here (leaving existing Mini processes untouched).
3. Independently verify Mini managed login, quota, and effective tool-disable configuration using hostile prompts and resumed threads.
4. Only after those gates pass, build a separate supervised process transport and wire it behind explicit configuration for a short private text acceptance test, before any Pixel/audio/TTS/action work.
