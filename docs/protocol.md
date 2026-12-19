# Brain Server Protocol (BRR-80)

> **Status: Minimal local server (`brain/`) and Flutter text transport (`mobile/`) implemented; no further live inference is permitted pending a separate topology decision, and no real Pixel acceptance test has been run yet.**
> The generic Ollama `/api/chat` adapter remains explicitly configurable via environment variables only. When `OLLAMA_BASE_URL` and `OLLAMA_MODEL` are not both configured, every turn fails visibly with `auth_not_configured`.

## Core Principles

- **Server-only configuration:** Provider URL/model live exclusively on the brain server via explicit environment variables. The Flutter/Android/iOS client connects only to the brain server (default `http://127.0.0.1:8080`), never to Ollama, and holds no provider credentials.
- **No artificial production provider:** Unconfigured servers return `auth_not_configured`. Deterministic providers are permitted strictly as injected test fixtures.
- **No desktop/CLI chat tools:** The brain server never invokes desktop apps or CLI tools for inference.
- **No client-supplied URLs:** Request payloads are strictly allow-listed; clients cannot specify upstream URLs or models.
- **TLS mandate:** Remote `OLLAMA_BASE_URL` values require `https://`. Plain `http://` is permitted strictly for loopback hosts (`localhost`, `127.0.0.1`, `::1`). Embedded credentials, query strings, and fragments are rejected.
- **Sanitized errors and logs:** Client-facing errors never expose credentials, stack traces, internal URLs/hostnames/IPs, raw upstream error bodies, or local filesystem paths.

## Transport and Local Networking Defaults

- **Default bind address:** `127.0.0.1` (`BRAIN_HOST` or `HOST`), port `8080` (`BRAIN_PORT` or `PORT`).
- **Pixel USB development:** Keep the server bound to `127.0.0.1:8080` and forward over USB:
  ```bash
  adb reverse tcp:8080 tcp:8080
  ```
  Android loopback cleartext (`127.0.0.1` and `localhost`) is enabled strictly in debug builds via `mobile/android/app/src/debug/res/xml/network_security_config.xml`. Release builds do not enable cleartext traffic.
- **Streaming format:** HTTP JSON control endpoints with Server-Sent Events (`text/event-stream; charset=utf-8`) for incremental turn output.

## Identifiers

| Identifier | Scope | Format / Purpose |
| --- | --- | --- |
| `session_id` | Conversation | Server-generated random opaque ID (`sess_<base64url>`). |
| `turn_id` | Single exchange | Client-supplied ID (`/^[A-Za-z0-9_-]{1,64}$/`) used for idempotency, conflict checks, and cancellation. |
| `event_id` | Stream event | Session-global monotonically increasing integer starting at `1` (mapped to SSE `id:`). |

## Implemented HTTP API

### `GET /healthz`

Returns `200 OK` with `{ status: "ok", provider_configured, limits }`.

### `POST /v1/sessions`

Accepts empty body or `{}` (rejects unknown fields and oversized bodies). Returns `201 Created`:

```json
{
  "session_id": "sess_...",
  "created_at": "2026-12-19T00:00:00.000Z",
  "last_event_id": 0,
  "provider_configured": false,
  "limits": {
    "max_input_length": 2000,
    "max_assistant_chars": 16000,
    "max_context_messages": 16,
    "max_context_chars": 4000,
    "max_history_messages": 40,
    "max_history_chars": 16000,
    "max_concurrent_turns": 1,
    "upstream_timeout_ms": 60000,
    "upstream_header_timeout_ms": 10000,
    "upstream_first_content_timeout_ms": 30000,
    "upstream_idle_timeout_ms": 15000,
    "session_ttl_ms": 1800000,
    "max_replay_events_per_turn": 200
  }
}
```

### `GET /v1/sessions/{session_id}`

Returns `200 OK` session snapshot with `messages` (immutable committed history), `active_turn_id`, truncation metadata, `last_event_id`, and retained `turns`. Returns `404 session_not_found` if unknown or expired.

### `POST /v1/sessions/{session_id}/turns`

Request body allow-list (only `turn_id` and `text`):

```json
{
  "turn_id": "turn_1",
  "text": "Hello"
}
```

Idempotency and conflict rules:

- New valid turn: returns `202 Accepted` with turn summary (`duplicate: false`), `stream_url`, and `snapshot_url`. If unconfigured, immediately fails the turn with `turn.error` (`auth_not_configured`) and includes `error` in the response.
- Repeated `(session_id, turn_id)` with the **same trimmed `text`**: returns `200 OK` (`duplicate: true`) and **never calls the provider twice**.
- Repeated `(session_id, turn_id)` with a **different `text`**: returns `409 Conflict` (`turn_conflict`).
- Submitting a different turn while another turn is active in the session: returns `409 Conflict` (`turn_conflict`, `retryable: true`).
- Submitting a new unique turn from any session while all global turn slots are occupied (`maxConcurrentTurns`, default `1`, no queue): rejected before side effects with `429 Too Many Requests` (`rate_limited`, `retryable: true`). Idempotent retries of an already-recorded `turn_id` with the same trimmed `text` still return `200 OK` (`duplicate: true`).

### `GET /v1/sessions/{session_id}/turns/{turn_id}/events`

Opens an SSE stream (`text/event-stream`). Accepts reconnect cursor via `Last-Event-ID` header or `?last_event_id=<n>` query param (if both are sent they must match).

Strict cursor validation:

- Must match `/^(?:0|[1-9][0-9]*)$/` and be a safe integer `<= session.last_event_id`.
- Empty, negative, non-numeric, fractional, duplicate, mismatched, or future cursors return `400 invalid_request`.
- If the requested cursor is older than evicted replay events (`cursor < evicted_through_event_id`), returns `410 Gone` with:
  ```json
  {
    "error": {
      "code": "replay_window_expired",
      "message": "Replay buffer expired for the requested event cursor. Recover via the snapshot endpoint.",
      "retryable": false
    },
    "snapshot_url": "/v1/sessions/sess_.../turns/turn_..."
  }
  ```

Each SSE event carries a JSON envelope with `session_id`, `turn_id`, `event_id`, `type`, and `data`:

| Event Type | Terminal | Description |
| --- | --- | --- |
| `turn.started` | No | Turn accepted and started. |
| `message.delta` | No | Incremental assistant text chunk (`data.text`). |
| `turn.completed` | Yes | Turn completed successfully (`data.length`, `data.telemetry`); immutable user+assistant messages committed to history. |
| `turn.cancelled` | Yes | Turn cancelled (`data.reason`, `data.telemetry`); assistant history not committed. |
| `turn.error` | Yes | Turn failed (`data.code`, `data.message`, `data.retryable`, optional `data.partial_length`, `data.telemetry`); assistant history not committed. |

Keepalives are emitted as SSE comment lines (`: keepalive\n\n`) so they do not consume `event_id` values or evict replay events.

Stream lifecycle:

- Every SSE stream terminates immediately after sending a terminal event.
- Client disconnect closes only that listener and does **not** cancel the upstream turn during the reconnect window.

### `GET /v1/sessions/{session_id}/turns/{turn_id}`

Turn snapshot recovery endpoint returning `status`, `user_text`, `assistant_text`, `committed`, `first_available_event_id`, `last_event_id`, `evicted_through_event_id`, `replay_truncated`, `error`, history truncation metadata (`history_truncated`, `dropped_message_count`), request context truncation metadata (`context_truncated`, `context_dropped_messages`, `context_message_count`, `context_char_count`), and sanitized per-turn `telemetry`.

### `POST /v1/sessions/{session_id}/turns/{turn_id}/cancel`

Idempotent cancellation accepting empty body or `{}`:

- Running turn: transitions immediately to `cancelled`, aborts the upstream request via `AbortController`, emits terminal `turn.cancelled`, closes all SSE listeners, and returns `200 OK` (`cancelled: true`).
- Already terminal turn: returns `200 OK` (`cancelled: false`) with existing terminal state unchanged.

Client cancellation semantics (`mobile/`):

- In transport mode, cancelling immediately isolates from late SSE/reconnect events, enters `cancelling` (`Cancel requested`), and keeps sending disabled until the server confirms a terminal outcome.
- If the cancel request fails or returns a non-terminal status, the client visibly surfaces `cancellation_unknown` with sanitized retryability instead of claiming cancellation succeeded. Retryable failures keep Cancel enabled so confirmation can be retried.
- If the server returns `completed` or `error` first, the client reconciles honestly from the returned snapshot rather than reporting a false cancellation.
- Cancelling before `createSession` finishes aborts locally without launching `submitTurn`. Cancelling while `submitTurn` is in flight waits for the submission attempt to settle and reconciles/cancels instead of firing a premature `404` race.

## Upstream Generation Budgets and Telemetry

Per-request Ollama `/api/chat` payload defaults (never mutates global model/NAS settings):

- `think`: `false` (optional startup env `OLLAMA_THINK`, strictly `"true"` or `"false"`)
- `options.num_predict`: `128` (optional startup env `OLLAMA_NUM_PREDICT`, integer `1..512`)
- `options.num_ctx`: `4096` (optional startup env `OLLAMA_NUM_CTX`, integer `512..8192`)

Request context bounding (including the current user input):

- Only contiguous trailing complete `(user, assistant)` pairs precede the current user turn.
- Capped at `maxContextMessages: 16` (at most 7 complete history pairs + current user = 15 messages) and `maxContextChars: 4000`.
- Sets deterministic `context_truncated`, `context_dropped_messages`, `context_message_count`, and `context_char_count` metadata on turns and telemetry; never silently sends over-cap payloads (`history_limit_exceeded`).

Output termination rules:

- `done_reason: "length"` or hitting `maxAssistantChars` terminates with explicit `output_limit_exceeded` (`retryable: false`), preserves partial visible text (and `partial_length` in `turn.error`), does not commit history, and aborts the upstream socket.
- `done: true` with zero visible `message.content` (even if `message.thinking` chunks arrived) terminates with explicit `empty_output` (`retryable: false`) and does not commit history.

Sanitized per-turn `telemetry` (included in terminal SSE events, turn snapshots, and structured local JSON logs correlated by `session_id` and `turn_id` on both success and failure):

- `requested`: `{ model, think, options: { num_predict, num_ctx } }`
- `returned_model`: sanitized short model name or `null`
- `context`: `{ message_count, char_count, truncated, dropped_messages }`
- `timings_ms`: `{ headers, first_raw_chunk, first_visible, total }`
- `counts`: `{ raw_bytes, thinking_chars, visible_chars, prompt_eval_count, eval_count }` (`thinking_chars` count only; thinking text is never stored, emitted, or logged)
- `durations_ns`: `{ total, load, prompt_eval, eval }`
- `done_reason`: sanitized string or `null`
- `outcome`: bounded outcome tag (`completed`, `cancelled`, `output_limit_exceeded`, `empty_output`, `timeout_headers`, `timeout_first_visible`, `timeout_idle`, `timeout_total`, `upstream_error`, `auth_not_configured`, `codex_runtime_unverified`, `internal_error`)
- `socket`: `{ aborted, destroyed }`

No prompt text, assistant text, thinking text, private URL, headers, or authentication details are emitted in logs or telemetry. No real 10-round acceptance claim is made for these budgets; prior serial Pixel rounds 1-8 worked and round 9 hit the 60s total deadline.

## Default Bounds (`brain/src/config.mjs`)

| Limit | Default |
| --- | --- |
| `maxRequestBodyBytes` | `16384` bytes (16 KiB; returns `413`) |
| `maxInputLength` | `2000` characters (`500` default in Flutter composer) |
| `maxAssistantChars` | `16000` characters |
| `maxContextMessages` | `16` messages (including current input; last complete pairs) |
| `maxContextChars` | `4000` characters (including current input) |
| `maxHistoryMessages` | `40` messages (20 pairs, drop-oldest) |
| `maxHistoryChars` | `16000` characters |
| `maxSessions` | `100` (oldest-idle eviction; cancels evicted active turn) |
| `maxConcurrentTurns` | `1` global across all sessions (no queue; `429 rate_limited`; startup env `MAX_CONCURRENT_TURNS` capped `1..4`) |
| `sessionTtlMs` | `1800000` ms (30 minutes idle TTL) |
| `maxRetainedTurnsPerSession` | `40` turns |
| `maxReplayEventsPerTurn` | `200` events |
| `maxListenersPerTurn` | `4` concurrent SSE listeners |
| `upstreamTimeoutMs` | `60000` ms overall request deadline |
| `upstreamHeaderTimeoutMs` | `10000` ms response headers deadline |
| `upstreamFirstContentTimeoutMs` | `30000` ms first visible `message.content` deadline (thinking/raw chunks do not reset it) |
| `upstreamIdleTimeoutMs` | `15000` ms idle stream timeout |
| `maxUpstreamLineBytes` | `65536` bytes per NDJSON line |
| `serverHeadersTimeoutMs` | `15000` ms |
| `serverRequestTimeoutMs` | `30000` ms |
| `serverKeepAliveTimeoutMs` | `5000` ms |

## Error Codes

Normalized error payload:

```json
{
  "error": {
    "code": "auth_not_configured",
    "message": "Model provider authorization is not configured on the server.",
    "retryable": false
  }
}
```

Codes: `auth_not_configured`, `codex_runtime_unverified`, `invalid_config`, `invalid_request`, `session_not_found`, `turn_not_found`, `turn_conflict`, `history_limit_exceeded`, `output_limit_exceeded`, `empty_output`, `replay_window_expired`, `rate_limited`, `provider_unavailable`, `method_not_allowed`, `not_found`, `internal_error`.

For optional server-side `BRAIN_PROVIDER=codex` selection (which remains fail-closed with `codex_runtime_unverified` and never enables real inference from environment variables alone), see [docs/codex_supervisor.md](codex_supervisor.md).

Client-only transport codes in `mobile/`: `backend_unavailable`, `invalid_stream`, `invalid_response`, `cancellation_unknown`.

## Future Voice Extension

Voice support (audio I/O, STT/TTS, barge-in) remains deferred until real provider authorization and Pixel text acceptance testing are complete.
