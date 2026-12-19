# Planned Brain Server Protocol

> **Status: Design contract only — not yet implemented.**
> There is no brain server and no authorized model provider yet. The `mobile/` Flutter client currently implements only an offline local chat UI slice that fails honestly with `auth_not_configured` (`Model provider not configured`). This document defines the planned minimal contract for the future text-first Pixel client milestone. Voice streaming will be specified in a later revision.

## Core Principles

- **Server-only credentials:** Model provider keys and tokens live exclusively on the brain server. The Flutter/Android/iOS client never stores or transmits provider credentials.
- **Authorization status:** Model provider integration is **awaiting authorization**. Programming OAuth is **not** chat API authorization.
- **No desktop/CLI chat tools:** The brain server must never invoke desktop apps or CLI tools to perform chat inference.
- **Honest failures:** Never fabricate responses or silently swallow errors. Until chat API authorization is configured, requests must fail visibly with `auth_not_configured`.
- **Sanitized data:** Never include real account IDs, authentication logs, internal network addresses, or local machine paths in payloads, logs, or fixtures.

## Transport and Local Networking Defaults

- **Default bind address:** `localhost` (`127.0.0.1`) on a configurable port (for example, `8080` as an illustrative placeholder only).
- **Pixel USB development:** Keep the server bound to `127.0.0.1` and forward the port with:
  ```bash
  adb reverse tcp:<port> tcp:<port>
  ```
  The Pixel client connects to `http://127.0.0.1:<port>`. Do not bind to public or LAN interfaces for local development.
- **Streaming format:** HTTP API with Server-Sent Events (`text/event-stream`) is the planned minimal default for incremental assistant output. Exact endpoint paths and framing will be finalized in the server implementation PR.

## Identifiers

Every interaction is scoped by three identifiers:

| Identifier | Scope | Purpose |
| --- | --- | --- |
| `session_id` | Conversation | Identifies a multi-turn session with bounded history and bounded lifetime. |
| `turn_id` | Single exchange | Unique ID for one user prompt and its corresponding assistant response within a session; used for idempotency and cancellation. |
| `event_id` | Stream event | Monotonically increasing identifier per session (or per turn, finalized in implementation) used for ordering and reconnect deduplication (mapped to SSE `id:`). |

## Multi-Turn and Bounded History

- The server maintains ordered turn history associated with `session_id`.
- History **must** be bounded on the server by explicit configurable limits:
  - maximum number of retained turns per session,
  - maximum message/context size per turn and per session,
  - idle session expiration (TTL).
- When a limit is reached, the server applies a deterministic policy (preferred: drop oldest complete turns and signal truncation via metadata; reject oversized single inputs with `history_limit_exceeded` or `invalid_request`).
- Clients must not upload unbounded history on every turn.

## Planned Streaming Events

Each SSE event carries a JSON envelope containing `session_id`, `turn_id`, `event_id`, `type`, and `data`.

| Event Type | Terminal | Description |
| --- | --- | --- |
| `turn.started` | No | Server accepted the turn and began processing. |
| `message.delta` | No | Incremental text chunk for the active turn. |
| `heartbeat` | No | Optional keepalive with no user-visible text. |
| `turn.completed` | Yes | Turn finished successfully. |
| `turn.cancelled` | Yes | Turn stopped after cancellation request or disconnect policy. |
| `turn.error` | Yes | Turn failed; client must display the error visibly. |

Illustrative SSE event example (design sketch only, not live server output):

```text
id: 12
event: message.delta
data: {"session_id":"sess_example","turn_id":"turn_example","event_id":12,"type":"message.delta","data":{"text":"Hello"}}
```

## Cancellation

- Clients may cancel an in-flight turn explicitly (for example, `POST /v1/sessions/{session_id}/turns/{turn_id}/cancel`) and/or by closing the active stream if no reconnect window is desired.
- Cancellation requests must be **idempotent**: cancelling an already completed or cancelled turn returns its terminal state without erroring destructively.
- The server should propagate cancellation upstream to stop model generation as soon as supported.
- Once stopped, the server emits a terminal `turn.cancelled` event.
- The client renders the cancelled state visibly and must not silently retry a cancelled turn.

## Reconnect and Deduplication

- The client persists the highest applied `event_id` for the active `session_id` / `turn_id` in memory for the lifetime of the turn/session.
- On a transient disconnect, the client reconnects using the SSE `Last-Event-ID` header (or explicit cursor parameter).
- The server retains a **bounded replay buffer** of recent events per session/turn:
  - Events with `event_id > Last-Event-ID` still in the buffer are replayed in order.
  - If the requested cursor has aged out of the replay buffer, the server emits a visible `replay_window_expired` error so the client can resync session state cleanly instead of showing partial text as complete.
- The client ignores any incoming event with `event_id <= last_applied_event_id` to prevent duplicate text or duplicate terminal transitions.
- Retrying turn submission with the same `(session_id, turn_id)` must be deduplicated server-side rather than starting duplicate model generation.

## Visible Errors

All errors must be returned in a normalized, sanitized structure and surfaced visibly in the UI:

```json
{
  "error": {
    "code": "auth_not_configured",
    "message": "Model provider authorization is not configured on the server.",
    "retryable": false
  }
}
```

Planned error codes:

- `auth_not_configured`: No authorized chat API credential is configured on the server.
- `unauthorized`: Client/session request is not authorized.
- `invalid_request`: Malformed payload or unsupported field.
- `turn_conflict`: Duplicate or conflicting in-flight turn state.
- `history_limit_exceeded`: Single turn or session request exceeds configured bounds.
- `replay_window_expired`: Reconnect cursor is older than the bounded replay buffer.
- `rate_limited`: Request throttled; client may retry after backoff when `retryable` is `true`.
- `provider_unavailable`: Upstream model provider failed or timed out.
- `internal_error`: Unexpected server failure (details omitted from client payload).

Error payloads must never contain provider credentials, stack traces, internal hostnames/IPs, account IDs, or local filesystem paths.

## Future Voice Extension

Voice support (audio input/output, speech-to-text, text-to-speech, barge-in) is deferred until the text-first Pixel milestone is complete. It is expected to reuse the same `session_id`, `turn_id`, `event_id`, cancellation, bounded history, and visible error semantics.

## Provenance

This protocol specification was generated by **Gemini via Antigravity**, with no authentication logs included.
