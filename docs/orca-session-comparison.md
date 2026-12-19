# Orca CLI Concepts vs. Voice-Assistant Session Model

## Scope and Evidence Boundary

This comparison is grounded solely in the official Orca CLI reference (`orca-official-cli-reference.md`) for mature session, task, and receipt concepts. The only runtime fact observed is that the coordinator's Mini process list showed an Orca provider running `app-server`.

- No Orca internal source code was read.
- No installed Orca bundle or private configuration was inspected or reverse-engineered.
- No Orca architecture internals were verified, and no Orca source code is reused.
- No multi-agent platform, plugin host, worktree manager, or mail/orchestration layer is added to this repository.
- **Artifact vs. MVP boundary:** This PR6 owned supervisor is an **offline experimental artifact**, not the current MVP chain, not the default production path, and not a prerequisite for the approved MVP.

## Approved MVP Thin Path vs. PR6 Experimental Artifact

### Approved MVP Thin Path (Separate Branch)

```text
phone (Flutter) -> laptop brain -> application-owned SSH stdio -> Mini official app-server 0.178
```

- Uses existing read-only / `on-request` / normal user permissions on the Mini.
- Does not depend on this PR6 owned supervisor artifact.
- Does not claim or require no-tools proof.

### PR6 Owned Supervisor (Offline Experimental Artifact)

```text
phone (Flutter) -> brain (Node 20 HTTP/SSE) -> owned official Codex app-server (stdio)
```

- Kept only as an offline experimental artifact for studying direct child-process lifecycle and receipt modeling; it is **not** the approved MVP or default production chain.
- One owned `app-server --listen stdio://` child process per provider instance with an app-owned empty `mkdtemp` cwd.
- Persistent native thread per brain session; each turn sends only the new user input (`currentText`).
- Global native concurrency `1`, single-use child lifecycle, no auto-restart, and no blind replay of uncertain turns.
- Within this experimental artifact, `BRAIN_PROVIDER=codex` remains fail-closed (`codex_runtime_unverified`) offline; this guard is artifact-only and does not define the default production path or gate the approved MVP.

## Borrowed Concepts

| Concept | Official Orca CLI Reference | PR6 Experimental Supervisor Artifact |
| --- | --- | --- |
| **Session identity** | Stable `orca_session_id:<id>` separated from transient terminal handles and provider conversation IDs (`agent list/show/read`). | Stable brain `session_id` mapped explicitly to a native `thread_id` and isolated from child process restarts. |
| **Task/request ID & retry** | Durable `operationId` (`--retry-launch`) and `requestId` (`--retry-request`) replay/dedupe accepted work instead of submitting twice. | Client-supplied `turn_id` enforces idempotent dedup on identical text, `409 turn_conflict` on mismatched text, and no blind replay on uncertain turns. |
| **Staged receipts** | `accepted: true` / `input_accepted` is distinct from `turn_started` and `agent wait` (`done` with explicit `outcome`; only `success` means answered). | HTTP `202 Accepted`, `turn/start` response, and `turn/interrupt` ACK are distinct from authoritative `turn/completed` (`completed`, `interrupted`, `failed`). |
| **Explicit unknown state** | Missing `state` means unknown (never done); `unproven`, `timed_out`, `fenced`, `refused`, and `unverifiable` close failures are surfaced explicitly. | `thread_uncertain` tracks reason and turn ownership; `cancellation_unknown` blocks subsequent dispatch until matching terminal confirmation; fatal transport closure triggers bounded shutdown and surfaces cleanup errors. |

## Differences

- **Narrow single-user scope:** Orca CLI coordinates multi-agent worktrees, mail/inboxes, plugins, artifacts, session search, and paired/remote hosts. The approved MVP uses a thin `phone (Flutter) -> laptop brain -> application-owned SSH stdio -> Mini official app-server 0.178` path, while this PR6 offline experimental artifact models a single-host `app-server` child process in dependency-free Node 20.
- **Direct stdio protocol:** The PR6 experimental artifact speaks structured JSON-RPC directly over `app-server` stdio pipes, whereas Orca CLI exposes both `chat` and `terminal` surfaces (`agent send/wait` for chat, `orchestration send` for terminal).
- **No daemon reuse or sleep/resume:** The PR6 experimental supervisor artifact owns one child process and tears it down irreversibly on fatal closure or explicit close; it never attaches to existing daemons or auto-restarts.
- **Shorter receipt lifecycle:** Orca documents a host receipt window (normally up to ~30 days) for same-host replay; the PR6 experimental artifact keeps bounded in-memory session/turn state with idle TTL eviction.

## Unknowns

- How Orca internally launches, supervises, configures, or isolates its `app-server` process (only its presence in the Mini process list was noted).
- Whether or how Orca restricts filesystem reads, inherited global MCP/apps/plugins/hooks, or tool execution upstream.
- Live behavior of target Codex `app-server` versions (`0.178.0` / `0.178.0-alpha.5`) under existing read-only / `on-request` / normal user permissions, real cancel latency, and reconnect conditions (no-tools proof is neither claimed nor required for the approved MVP).
- Internal storage, fencing, and recovery mechanics behind Orca's documented session/receipt commands.
