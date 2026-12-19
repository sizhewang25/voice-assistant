# Thin `codex-ssh` Provider

Minimal text-first path connecting the existing mobile client and `brain/` HTTP/SSE server to an official Codex `app-server --listen stdio://` process launched over an application-owned SSH child.

> **Scope:** Text-first MVP only. Audio capture/playback comes later.
> **Auth & tools:** Uses the existing Codex authentication and permissions on the remote host. No credentials are read, copied, or committed. This provider does **not** claim a no-tools guarantee; server-initiated approval requests are never auto-accepted and emit a bounded `awaiting_approval` signal/error.

## Environment Configuration (Local Only)

Default startup with no environment variables remains unconfigured (`auth_not_configured`). Existing `OLLAMA_BASE_URL` / `OLLAMA_MODEL` behavior is unchanged.

To explicitly enable the thin SSH provider, supply all three variables outside the repository (do **not** commit private targets, IPs, hostnames, or local paths):

```bash
BRAIN_PROVIDER=codex-ssh \
CODEX_SSH_TARGET=<user>@<host> \
CODEX_REMOTE_CWD=/path/to/remote/workspace \
node brain/src/server.mjs
```

- `BRAIN_PROVIDER=codex-ssh` is required; setting only `CODEX_SSH_TARGET` or `CODEX_REMOTE_CWD` does not activate this provider.
- Missing or invalid `CODEX_SSH_TARGET` / `CODEX_REMOTE_CWD` fails fast with `invalid_config`.
- Fixed SSH binary: `/usr/bin/ssh` with `shell: false`.
- Fixed SSH args: `-T -oBatchMode=yes -oStrictHostKeyChecking=yes -oConnectTimeout=8 -oServerAliveInterval=15 -oServerAliveCountMax=3 -- <target> <remote-cmd>` (no `-n`, no PTY, no daemon/app-server channel reuse).
- Fixed remote command: shell-quoted `cd`, writes `VOICE_ASSISTANT_CODEX_LAUNCHER_PID=<pid>` to stderr only (never into JSONL stdout), then `exec env PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin /opt/homebrew/bin/codex app-server --listen stdio://`.
- Trusted `thread/start` settings are set exclusively server-side: `cwd` (operator `CODEX_REMOTE_CWD`), `sandbox: "read-only"`, `approvalPolicy: "on-request"`, `approvalsReviewer: "user"`. Caller config/auth RPC passthrough remains forbidden.
- Subsequent turns send only the new user text onto the persistent native thread.

## Process Ownership & Remote PID Verification Required

- On launch and PID marker receipt, the server emits a sanitized JSON log entry containing `local_pid`, `remote_launcher_pid`, and `remote_exit_proven: false`. All other stderr bytes are discarded and never logged or forwarded.
- The remote `codex` launcher may be a Node wrapper that spawns a native child process.
- On shutdown, `close()` closes stdin, waits a bounded deadline for the owned SSH child to exit, and sends `SIGTERM` to that owned SSH child **only** on deadline.
- Never use `pkill` or name-based kills, and never touch pre-existing remote processes.
- **SSH close does not prove remote exit** (`remote_exit_proven: false`). Operators running live trials must verify exit of the exact owned remote launcher PID (and any child spawned by it) directly on the remote host.

## Approvals, Cancellation, and Offline Tests

- Server-initiated approval requests are immediately denied with JSON-RPC error `-32001`, emit a sanitized `awaiting_approval` log event, and fail the turn with `turn.error` code `awaiting_approval` (`retryable: false`).
- Cancellation waits for authoritative native `turn/completed` (`interrupted`). An interrupt ACK alone never confirms cancellation; timeouts or RPC failures report `cancelled: false` with `cancellation_unknown: true`.
- Accepted turns are never auto-retried, and a dead SSH transport is never auto-restarted.
- Run offline tests (injected in-memory SSH child, no network/model):

```bash
node --test brain/test/*.test.mjs
```
