# Codex Stdio Supervisor and Brain Provider Integration

> **Status: Fail-closed interface wired with synthetic Node fixture tests only. Real Codex `app-server` inference is NOT enabled by environment variables alone and runtime isolation is NOT proven.**

## Components

- `brain/src/codex/supervisor.mjs`: Owned single-child stdio supervisor (`createCodexSupervisor`).
  - Validates an explicit absolute `binaryPath` (never PATH discovery, never shell execution, never caller-supplied `argv`).
  - Optional `binarySha256` pin checked via streaming SHA-256 + constant-time comparison before execution.
  - Explicit `probeVersion()` runs ONLY `[binaryRealPath, '--version']` with bounded output (`maxVersionOutputBytes: 4096`) and bounded deadline (`versionTimeoutMs: 5000`). Accepts strictly `0.178.0` and `0.178.0-alpha.5` (accepting version does **not** prove full compatibility; `compatibility_proven: false`).
  - Uses `createDefaultRuntimePolicyVerifier()` by default, returning `verified: false` (`codex_runtime_unverified`) before touching the binary, creating temp directories, or spawning `app-server`.
  - An injected operator `policyVerifier` must return `verified: true` **and** match the exact `expectedRealPath`, `expectedSha256`, and `expectedVersion` (plus optional `expectedArgs` matching `['app-server', '--listen', 'stdio://']`).
  - Creates a fresh app-owned empty `mkdtemp` directory (`va-codex-*`, `0700`), spawns `app-server --listen stdio://` with `shell: false` and own stdio pipes, drains stderr counting bytes only, never reads/copies OAuth tokens or global config, and never overrides `HOME` or `CODEX_HOME`.
  - Single-use lifecycle with no attach/reuse/daemon/proxy/control socket and no auto-restart. Terminates only its own child (`SIGTERM`, then `SIGKILL` after `stopTimeoutMs`) and deletes only directories it created.
- `brain/src/codex/bridge.mjs`: Existing offline JSON-RPC bridge extended minimally with `hasActiveOrUncertainOccupancy()`, `releaseSession(sessionId)`, `pruneIdleSessions(maxIdleMs)`, `whenClosed` (single terminal closure promise), and uncertainty reason/ownership tracking so matching authoritative `turn/completed` (`interrupted`/`completed`/`failed`) clears only ordinary cancel-related (or output-limit) uncertainty for that exact turn while preserving process-loss, unknown-submit, timeout, and unrelated locks.
- `brain/src/codex/provider.mjs`: Brain provider adapter (`createCodexProvider`) pairing the supervisor and bridge.
  - Defaults to `configured: false` with `getUnavailableError()` returning `codex_runtime_unverified` when using the default built-in verifier.
  - Subscribes immediately to `bridge.whenClosed` before `initialize()` and runs one idempotent bounded own-supervisor shutdown on fatal post-initialize closure (including idle, with no active `streamChat`), surfacing cleanup errors via `codex.supervisor_cleanup_error` and rejected `close()` without auto-restart or replay.
  - Uses persistent native threads per brain session and sends only the NEW turn text (`currentText`), never duplicate full history.
  - Enforces global native concurrency `1` across all sessions and blocks subsequent turns whenever native occupancy is active or uncertain (even after brain-local cancel transitions to terminal `cancelled`).
  - Propagates real failures, quota (`rate_limited`), `empty_output`, and `output_limit_exceeded` (keeping native thread locked until confirmed native terminal).
  - Safely releases only idle, non-uncertain sessions on store TTL/eviction; awaits bounded `close()` on server shutdown.

## Configuration

The server preserves existing unconfigured and Ollama defaults:

| Environment variable | Effect |
| --- | --- |
| *(unset)* | Existing behavior: Ollama if both `OLLAMA_BASE_URL` and `OLLAMA_MODEL` are set; otherwise `unconfigured` (`auth_not_configured`). |
| `BRAIN_PROVIDER=ollama` | Requires both `OLLAMA_BASE_URL` and `OLLAMA_MODEL`. |
| `BRAIN_PROVIDER=codex` | Selects `createCodexProvider` with the default built-in unverified policy verifier. `/healthz` reports `provider_configured: false`; turn requests fail visibly with `codex_runtime_unverified` and do **not** launch `app-server`. |
| `CODEX_BINARY_PATH` | Optional absolute path to the fixed binary (validated strictly; relative paths, control chars, and whitespace padding fail with `invalid_config`). |
| `CODEX_BINARY_SHA256` | Optional 64-character hex SHA-256 pin for the resolved binary. |

There is **no** environment variable, query parameter, or client payload flag that bypasses the policy verifier or asserts unsafe no-tools mode.

## Official Schema and Config Limits (No Guessed Flags)

The bridge emits only verified minimal JSON-RPC fields and does **not** invent unverified no-tools flags:

- `initialize`: `{ clientInfo: { name, version, title? } }` (no guessed capabilities).
- `thread/start`: `{}` (no required fields confirmed on Mini stable `0.178.0`).
- `thread/resume`: `{ threadId }`.
- `turn/start`: `{ threadId, input: [{ type: 'text', text }] }` (new text only).
- `turn/interrupt`: `{ threadId, turnId }`.

Server-initiated requests (approvals, dynamic tool calls, auth refresh, etc.) are denied client-side with JSON-RPC error `-32001`, and unsupported tool notifications are surfaced with `upstream_prevention_proven: false`. Client-side denial is **not** proof that tools were disabled upstream.

## Fixture and Test Instructions

Tests use the synthetic Node 20 child fixture at `brain/test/fixtures/codex_app_server_fixture.mjs` (never a real Codex binary or account). Run from repository root:

```bash
node --test brain/test/*.test.mjs
```

Or run only the supervisor/provider integration tests:

```bash
node --test brain/test/codex_supervisor_and_provider.test.mjs
```

You can inspect the fixture's synthetic `--version` behavior directly:

```bash
node brain/test/fixtures/codex_app_server_fixture.mjs --version
```

The test harness wraps `brain/test/fixtures/codex_app_server_fixture.mjs` in a temporary `0755` POSIX wrapper inside an ephemeral `mkdtemp` directory cleaned up in `t.after()`, and injects an exact-identity `policyVerifier` strictly for that temporary test child. The fixture records only synthetic metadata (argv, cwd entry count, hashed `HOME`/`CODEX_HOME` equality checks, hashed input length/count, interrupt/denial/signal events) and never prints raw prompts, environment values, or credentials.

## Blockers Before Any Real Laptop Trial

Real `app-server` inference remains **blocked** on unresolved concrete file, extension, and tool isolation gaps on the fixed target versions (`0.178.0` and `0.178.0-alpha.5`). No new login or deployment is requested now. The three required blockers to verify outside this PR are:

1. **Filesystem read isolation unproven:** `readOnly` sandbox mode still permits user file reads on these fixed versions and is not chat-only isolation.
2. **Inherited global extensions not disabled:** Global MCP servers, apps, plugins, and hooks are not established disabled for a spawned `app-server` without a verified isolation policy.
3. **No-tools claim unproven:** The official `app-server` schema/config surface does not yet prove upstream disabling of all tools/actions; denying server-initiated requests client-side (`-32001`) is defense-in-depth only.

Note on version matching: Accepting `0.178.0` or `0.178.0-alpha.5` is limited compatibility evidence (`compatibility_proven: false`), not a requirement to prove all possible protocol behavior before a minimal authorized trial.

## Deferred Real Laptop Trial Scope (Only After Isolation Is Verified)

**Do not run now.** No new login or deployment is requested at this stage. Only after an operator supplies verified isolation resolving the three concrete blockers above, the planned minimal laptop trial covers:

1. Short replies capped at **max two short sentences**.
2. Multi-turn **continuation** on a single persistent native thread (sending only new text per turn).
3. Explicit **cancel/interrupt** confirmation verifying ACK vs terminal `interrupted` behavior and occupancy locking.
