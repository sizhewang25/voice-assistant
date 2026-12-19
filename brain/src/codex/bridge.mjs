import { sanitizeTelemetry } from '../diagnostics.mjs';
import { BrainError } from '../errors.mjs';
import {
  createJsonlFrameDecoder,
  encodeJsonlFrame,
  isPlainObject,
} from './framing.mjs';
import {
  assertAllowedNotificationMethod,
  assertAllowedRequestMethod,
  assertOnlyAllowedKeys,
  buildInitializeParams,
  buildServerRequestDenial,
  buildThreadResumeParams,
  buildThreadStartParams,
  buildTurnInterruptParams,
  buildTurnStartParams,
  classifyUnsupportedToolEvent,
  normalizeJsonRpcError,
  normalizeRateLimitSnapshot,
  normalizeTurnError,
  validateInitializeResponse,
  validateThreadResponse,
  validateTurnPayload,
} from './protocol.mjs';

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export const DEFAULT_BRIDGE_LIMITS = Object.freeze({
  maxLineBytes: 64 * 1024,
  maxSessions: 100,
  maxRetainedTurnsPerSession: 40,
  maxInputLength: 2000,
  maxAssistantChars: 16000,
  maxPendingRequests: 16,
  maxEarlyNotificationsPerThread: 256,
  maxEarlyNotificationBytes: 128 * 1024,
  maxRetryNotificationsPerTurn: 16,
  maxDedupIdsPerTurn: 256,
  requestTimeoutMs: 15 * 1000,
  turnTimeoutMs: 60 * 1000,
  turnIdleTimeoutMs: 15 * 1000,
  interruptTimeoutMs: 5 * 1000,
});

const START_SESSION_KEYS = new Set(['sessionId']);
const RESUME_SESSION_KEYS = new Set(['sessionId', 'threadId']);
const SUBMIT_TURN_KEYS = new Set(['sessionId', 'turnId', 'text']);
const INTERRUPT_TURN_KEYS = new Set(['sessionId', 'turnId', 'timeoutMs']);

function assertPositiveInt(value, label, max = 10 * 60 * 1000) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new TypeError(`${label} must be an integer between 1 and ${max}.`);
  }
  return value;
}

function assertInjectedTransport(transport) {
  if (!transport || typeof transport !== 'object') {
    throw new TypeError('createCodexStdioBridge requires an injected process-like transport.');
  }
  if (
    typeof transport.on !== 'function' ||
    typeof transport.removeListener !== 'function'
  ) {
    throw new TypeError('transport must implement EventEmitter on() and removeListener().');
  }
  if (!transport.stdin || typeof transport.stdin.write !== 'function') {
    throw new TypeError('transport.stdin must implement write().');
  }
  if (
    !transport.stdout ||
    typeof transport.stdout.on !== 'function' ||
    typeof transport.stdout.removeListener !== 'function'
  ) {
    throw new TypeError('transport.stdout must implement EventEmitter on() and removeListener().');
  }
}

function isValidClientId(value) {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function isTerminalStatus(status) {
  return status === 'completed' || status === 'cancelled' || status === 'error';
}

function turnKey(threadId, nativeTurnId) {
  return `${threadId}\0${nativeTurnId}`;
}

function estimatePayloadBytes(value) {
  try {
    return Buffer.byteLength(JSON.stringify(value), 'utf8');
  } catch {
    return Infinity;
  }
}

/**
 * Minimal OFFLINE Codex stdio JSON-RPC protocol bridge.
 *
 * Accepts ONLY an injected process-like EventEmitter/stdio transport.
 * Does NOT import child_process, spawn binaries, read environment variables,
 * register itself with the brain server, or auto-restart dead transports.
 */
export function createCodexStdioBridge({
  transport,
  clientInfo = { name: 'voice-assistant-brain', version: '0.1.0' },
  limits = {},
  onEvent = () => {},
  clock = () => Date.now(),
} = {}) {
  assertInjectedTransport(transport);
  if (typeof onEvent !== 'function') {
    throw new TypeError('onEvent must be a function.');
  }
  if (typeof clock !== 'function') {
    throw new TypeError('clock must be a function.');
  }

  const effectiveLimits = Object.freeze({
    maxLineBytes: assertPositiveInt(
      limits.maxLineBytes ?? DEFAULT_BRIDGE_LIMITS.maxLineBytes,
      'limits.maxLineBytes',
      1024 * 1024,
    ),
    maxSessions: assertPositiveInt(
      limits.maxSessions ?? DEFAULT_BRIDGE_LIMITS.maxSessions,
      'limits.maxSessions',
      10000,
    ),
    maxRetainedTurnsPerSession: assertPositiveInt(
      limits.maxRetainedTurnsPerSession ?? DEFAULT_BRIDGE_LIMITS.maxRetainedTurnsPerSession,
      'limits.maxRetainedTurnsPerSession',
      10000,
    ),
    maxInputLength: assertPositiveInt(
      limits.maxInputLength ?? DEFAULT_BRIDGE_LIMITS.maxInputLength,
      'limits.maxInputLength',
      100000,
    ),
    maxAssistantChars: assertPositiveInt(
      limits.maxAssistantChars ?? DEFAULT_BRIDGE_LIMITS.maxAssistantChars,
      'limits.maxAssistantChars',
      1024 * 1024,
    ),
    maxPendingRequests: assertPositiveInt(
      limits.maxPendingRequests ?? DEFAULT_BRIDGE_LIMITS.maxPendingRequests,
      'limits.maxPendingRequests',
      1024,
    ),
    maxEarlyNotificationsPerThread: assertPositiveInt(
      limits.maxEarlyNotificationsPerThread ?? DEFAULT_BRIDGE_LIMITS.maxEarlyNotificationsPerThread,
      'limits.maxEarlyNotificationsPerThread',
      10000,
    ),
    maxEarlyNotificationBytes: assertPositiveInt(
      limits.maxEarlyNotificationBytes ?? DEFAULT_BRIDGE_LIMITS.maxEarlyNotificationBytes,
      'limits.maxEarlyNotificationBytes',
      16 * 1024 * 1024,
    ),
    maxRetryNotificationsPerTurn: assertPositiveInt(
      limits.maxRetryNotificationsPerTurn ?? DEFAULT_BRIDGE_LIMITS.maxRetryNotificationsPerTurn,
      'limits.maxRetryNotificationsPerTurn',
      1000,
    ),
    maxDedupIdsPerTurn: assertPositiveInt(
      limits.maxDedupIdsPerTurn ?? DEFAULT_BRIDGE_LIMITS.maxDedupIdsPerTurn,
      'limits.maxDedupIdsPerTurn',
      10000,
    ),
    requestTimeoutMs: assertPositiveInt(
      limits.requestTimeoutMs ?? DEFAULT_BRIDGE_LIMITS.requestTimeoutMs,
      'limits.requestTimeoutMs',
    ),
    turnTimeoutMs: assertPositiveInt(
      limits.turnTimeoutMs ?? DEFAULT_BRIDGE_LIMITS.turnTimeoutMs,
      'limits.turnTimeoutMs',
    ),
    turnIdleTimeoutMs: assertPositiveInt(
      limits.turnIdleTimeoutMs ?? DEFAULT_BRIDGE_LIMITS.turnIdleTimeoutMs,
      'limits.turnIdleTimeoutMs',
    ),
    interruptTimeoutMs: assertPositiveInt(
      limits.interruptTimeoutMs ?? DEFAULT_BRIDGE_LIMITS.interruptTimeoutMs,
      'limits.interruptTimeoutMs',
    ),
  });

  const validatedInitParams = buildInitializeParams(clientInfo);
  const decoder = createJsonlFrameDecoder({
    maxLineBytes: effectiveLimits.maxLineBytes,
  });

  let state = 'idle'; // 'idle' | 'initializing' | 'ready' | 'closed'
  let closed = false;
  let closeInfo = null;
  let listenersAttached = false;
  let initPromise = null;
  let serverInfo = null;
  let nextRequestId = 1;
  let connectionEventId = 0;

  const closedDeferred = createDeferred();
  const pendingRequests = new Map(); // id -> { method, timer, resolve, reject }
  const sessions = new Map(); // sessionId -> sessionRecord
  const threadToSession = new Map(); // threadId -> sessionId
  const pendingSessionStarts = new Map(); // sessionId -> { sessionId, kind, requestedThreadId, promise }
  const pendingThreadResumes = new Map(); // threadId -> reservationEntry
  const turnByNativeKey = new Map(); // `${threadId}\0${nativeTurnId}` -> turnRecord
  const earlyBuffers = new Map(); // threadId -> { items: [], bytes: 0 }

  const emitRaw = (session, turnId, type, data) => {
    const eventId = session ? ++session.lastEventId : ++connectionEventId;
    const envelope = Object.freeze({
      session_id: session ? session.id : null,
      turn_id: turnId ?? null,
      event_id: eventId,
      type,
      data: Object.freeze({ ...data }),
    });
    if (session && turnId) {
      const turn = session.turns.get(turnId);
      if (turn) {
        turn.lastEventId = eventId;
      }
    }
    try {
      onEvent(envelope);
    } catch {
      // Event observers must never alter protocol state.
    }
    return envelope;
  };

  const writeFrame = (frame) => {
    if (closed || transport.stdin.destroyed || transport.stdin.writableEnded) {
      throw new BrainError(
        'provider_unavailable',
        'Codex transport is closed.',
        502,
        false,
      );
    }
    let line;
    try {
      line = encodeJsonlFrame(frame, effectiveLimits.maxLineBytes);
    } catch (err) {
      if (err && typeof err === 'object') {
        err.notSent = true;
      }
      throw err;
    }
    transport.stdin.write(line);
  };

  const sendNotification = (method) => {
    assertAllowedNotificationMethod(method);
    writeFrame({ method });
  };

  const sendRequest = (method, params, timeoutMs = effectiveLimits.requestTimeoutMs) => {
    assertAllowedRequestMethod(method);
    if (closed) {
      return Promise.reject(
        new BrainError('provider_unavailable', 'Codex transport is closed.', 502, false),
      );
    }
    if (pendingRequests.size >= effectiveLimits.maxPendingRequests) {
      const busyErr = new BrainError('rate_limited', 'Too many pending upstream requests.', 429, true);
      busyErr.notSent = true;
      return Promise.reject(busyErr);
    }
    const id = nextRequestId++;
    const deferred = createDeferred();
    const timer = setTimeout(() => {
      const entry = pendingRequests.get(id);
      if (!entry) {
        return;
      }
      pendingRequests.delete(id);
      const err = new BrainError(
        'provider_unavailable',
        `Upstream request timed out (${method}).`,
        504,
        false,
      );
      err.timedOut = true;
      err.outcome = 'timeout_total';
      entry.reject(err);
    }, timeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    pendingRequests.set(id, {
      method,
      timer,
      resolve: deferred.resolve,
      reject: deferred.reject,
    });

    try {
      writeFrame({ id, method, params });
    } catch (err) {
      clearTimeout(timer);
      pendingRequests.delete(id);
      deferred.reject(err);
    }

    return deferred.promise;
  };

  const clearTurnTimers = (turn) => {
    if (turn.totalTimer !== null) {
      clearTimeout(turn.totalTimer);
      turn.totalTimer = null;
    }
    if (turn.idleTimer !== null) {
      clearTimeout(turn.idleTimer);
      turn.idleTimer = null;
    }
  };

  const buildTurnTelemetry = (turn, outcome) => sanitizeTelemetry({
    context: {
      message_count: 1,
      char_count: turn.userText.length,
      truncated: false,
      dropped_messages: 0,
    },
    timings_ms: {
      first_visible: turn.firstVisibleMs,
      total: Math.max(0, clock() - turn.startedAtMs),
    },
    counts: {
      visible_chars: turn.assistantText.length,
    },
    outcome,
    socket: {
      aborted: turn.cancelRequested,
      destroyed: closed,
    },
  });

  const buildTurnSummary = (session, turn) => Object.freeze({
    session_id: session.id,
    turn_id: turn.id,
    thread_id: session.threadId,
    native_turn_id: turn.nativeTurnId,
    status: turn.status,
    outcome: turn.outcome,
    accepted: turn.accepted,
    uncertain: turn.status === 'uncertain',
    assistant_text: turn.assistantText,
    error: turn.error,
    last_event_id: turn.lastEventId,
  });

  const finalizeTurn = (session, turn, {
    status,
    outcome,
    error = null,
    reason = null,
    partialLength = null,
    cancellationUnknown = false,
    preserveOccupancy = false,
  }) => {
    if (isTerminalStatus(turn.status) || turn.finalized) {
      return false;
    }
    turn.finalized = true;
    clearTurnTimers(turn);
    turn.status = status;
    turn.outcome = outcome;
    turn.error = error ? Object.freeze({ ...error }) : null;
    turn.completedAtMs = clock();
    if (status !== 'uncertain' && !preserveOccupancy && session.activeTurnId === turn.id) {
      session.activeTurnId = null;
    }
    session.lastAccessAt = clock();

    const telemetry = buildTurnTelemetry(turn, outcome);

    if (status === 'completed') {
      emitRaw(session, turn.id, 'turn.completed', {
        length: turn.assistantText.length,
        outcome: 'completed',
        telemetry,
      });
    } else if (status === 'cancelled') {
      emitRaw(session, turn.id, 'turn.cancelled', {
        reason: reason ?? 'interrupted',
        outcome: 'cancelled',
        telemetry,
      });
    } else {
      const payload = {
        code: error?.code ?? 'provider_unavailable',
        message: error?.message ?? 'Upstream turn failed.',
        retryable: Boolean(error?.retryable),
        outcome,
        ...(reason ? { reason } : {}),
        ...(partialLength !== null ? { partial_length: partialLength } : {}),
        ...(cancellationUnknown ? { cancellation_unknown: true } : {}),
        telemetry,
      };
      emitRaw(session, turn.id, 'turn.error', payload);
    }

    turn.completionDeferred.resolve(
      Object.freeze({
        session_id: session.id,
        turn_id: turn.id,
        native_turn_id: turn.nativeTurnId,
        status: turn.status,
        cancelled: turn.status === 'cancelled',
        outcome: turn.outcome,
        uncertain: turn.status === 'uncertain',
        cancellation_unknown: cancellationUnknown || turn.status === 'uncertain',
        assistant_text: turn.assistantText,
        error: turn.error,
      }),
    );

    return true;
  };

  const lockSessionUncertainty = (session, {
    reason,
    turnId = null,
    nativeTurnId = null,
    clearableBy = 'none',
  }) => {
    const current = session.uncertainty;
    if (session.threadUncertain && !current) {
      // Untracked/unrelated uncertainty already present; never downgrade it.
      return;
    }
    if (current && current.clearableBy === 'none') {
      // Non-clearable lock (process loss, unknown submit, timeout, etc.) is sticky.
      session.threadUncertain = true;
      return;
    }
    if (
      current &&
      clearableBy !== 'none' &&
      (current.turnId !== turnId || current.nativeTurnId !== nativeTurnId)
    ) {
      // Different turn owns the existing uncertainty lock; never overwrite it.
      session.threadUncertain = true;
      return;
    }
    session.threadUncertain = true;
    session.uncertainty = Object.freeze({
      reason,
      turnId,
      nativeTurnId,
      clearableBy,
    });
  };

  const canClearSessionUncertainty = (session, turn, expectedClearableBy, nativeTurnId) => {
    if (closed || !session.threadUncertain) {
      return false;
    }
    const current = session.uncertainty;
    if (!current || current.clearableBy !== expectedClearableBy) {
      return false;
    }
    if (session.activeTurnId !== turn.id) {
      return false;
    }
    if (!turn.nativeTurnId || !nativeTurnId || turn.nativeTurnId !== nativeTurnId) {
      return false;
    }
    return current.turnId === turn.id && current.nativeTurnId === turn.nativeTurnId;
  };

  const clearSessionUncertainty = (session, turn, expectedClearableBy, nativeTurnId) => {
    if (!canClearSessionUncertainty(session, turn, expectedClearableBy, nativeTurnId)) {
      return false;
    }
    session.threadUncertain = false;
    session.uncertainty = null;
    return true;
  };

  const resetIdleTimer = (session, turn) => {
    if (turn.finalized || closed) {
      return;
    }
    if (turn.idleTimer !== null) {
      clearTimeout(turn.idleTimer);
      turn.idleTimer = null;
    }
    turn.idleTimer = setTimeout(() => {
      if (turn.finalized) {
        return;
      }
      lockSessionUncertainty(session, {
        reason: 'timeout_idle',
        turnId: turn.id,
        nativeTurnId: turn.nativeTurnId,
        clearableBy: 'none',
      });
      finalizeTurn(session, turn, {
        status: 'uncertain',
        outcome: 'timeout_idle',
        error: {
          code: 'provider_unavailable',
          message: 'Upstream turn timed out while idle.',
          retryable: false,
        },
        reason: 'timeout_idle',
        cancellationUnknown: turn.cancelRequested,
      });
    }, effectiveLimits.turnIdleTimeoutMs);
    if (typeof turn.idleTimer.unref === 'function') {
      turn.idleTimer.unref();
    }
  };

  const startTurnTimers = (session, turn) => {
    turn.totalTimer = setTimeout(() => {
      if (turn.finalized) {
        return;
      }
      lockSessionUncertainty(session, {
        reason: 'timeout_total',
        turnId: turn.id,
        nativeTurnId: turn.nativeTurnId,
        clearableBy: 'none',
      });
      finalizeTurn(session, turn, {
        status: 'uncertain',
        outcome: 'timeout_total',
        error: {
          code: 'provider_unavailable',
          message: 'Upstream turn exceeded total deadline.',
          retryable: false,
        },
        reason: 'timeout_total',
        cancellationUnknown: turn.cancelRequested,
      });
    }, effectiveLimits.turnTimeoutMs);
    if (typeof turn.totalTimer.unref === 'function') {
      turn.totalTimer.unref();
    }
    resetIdleTimer(session, turn);
  };

  const emitUnsupportedTool = (session, turnId, toolInfo) => {
    emitRaw(session, turnId, 'codex.unsupported_tool_event', toolInfo);
  };

  const recordDedupKey = (turn, key) => {
    if (turn.seenDedupKeys.has(key)) {
      return false;
    }
    if (turn.seenDedupKeys.size >= effectiveLimits.maxDedupIdsPerTurn) {
      return true; // Bounded: stop growing set rather than silently dropping events.
    }
    turn.seenDedupKeys.add(key);
    return true;
  };

  const processTurnNotification = (session, turn, method, params) => {
    if (turn.finalized) {
      if (turn.awaitingNativeTerminal) {
        if (method !== 'turn/completed') {
          // Locally finalized (e.g., output limit): never grow output, emit deltas,
          // or alter reported result; only consume authoritative turn/completed.
          return;
        }
        let validated;
        try {
          validated = validateTurnPayload(params.turn);
        } catch {
          emitRaw(session, turn.id, 'codex.protocol_error', {
            code: 'invalid_turn_status',
            message: 'Native turn completion payload was invalid; keeping thread locked.',
          });
          return;
        }
        if (
          validated.turnId !== turn.nativeTurnId ||
          (
            validated.status !== 'completed' &&
            validated.status !== 'interrupted' &&
            validated.status !== 'failed'
          )
        ) {
          emitRaw(session, turn.id, 'codex.protocol_error', {
            code: 'invalid_turn_status',
            message: 'Native turn completion had a non-terminal or mismatched status; keeping thread locked.',
          });
          return;
        }
        turn.awaitingNativeTerminal = false;
        turn.nativeTerminalConfirmed = true;
        turn.nativeTerminalStatus = validated.status;
        if (session.activeTurnId === turn.id) {
          clearSessionUncertainty(session, turn, 'output_limit_terminal', validated.turnId);
          session.activeTurnId = null;
        }
        session.lastAccessAt = clock();
        emitRaw(session, turn.id, 'codex.turn_reconciled', {
          native_status: validated.status,
          outcome: turn.outcome,
          thread_uncertain: session.threadUncertain,
        });
        if (turn.nativeTerminalDeferred) {
          turn.nativeTerminalDeferred.resolve({
            confirmed: true,
            native_status: validated.status,
          });
        }
      }
      // Suppress duplicate completions / late notifications for finalized turns.
      return;
    }

    if (method === 'turn/started') {
      if (turn.sawNativeStarted) {
        return;
      }
      turn.sawNativeStarted = true;
      turn.accepted = true;
      resetIdleTimer(session, turn);
      return;
    }

    if (method === 'item/agentMessage/delta') {
      if (typeof params.delta !== 'string' || params.delta.length === 0) {
        return;
      }
      resetIdleTimer(session, turn);
      if (turn.firstVisibleMs === null) {
        turn.firstVisibleMs = Math.max(0, clock() - turn.startedAtMs);
      }
      // NOTE: Deliberately do NOT dedup equal-text deltas because
      // AgentMessageDeltaNotification has no upstream sequence ID.
      const remaining = effectiveLimits.maxAssistantChars - turn.assistantText.length;
      if (params.delta.length > remaining) {
        if (remaining > 0) {
          const slice = params.delta.slice(0, remaining);
          turn.assistantText += slice;
          emitRaw(session, turn.id, 'message.delta', { text: slice });
        }
        const needsNativeTermination = Boolean(turn.nativeTurnId);
        if (needsNativeTermination) {
          turn.awaitingNativeTerminal = true;
          turn.nativeTerminalDeferred = createDeferred();
          lockSessionUncertainty(session, {
            reason: 'output_limit_awaiting_terminal',
            turnId: turn.id,
            nativeTurnId: turn.nativeTurnId,
            clearableBy: 'output_limit_terminal',
          });
        }
        finalizeTurn(session, turn, {
          status: 'error',
          outcome: 'output_limit_exceeded',
          error: {
            code: 'output_limit_exceeded',
            message: 'Assistant response exceeded the configured limit.',
            retryable: false,
          },
          partialLength: turn.assistantText.length,
          cancellationUnknown: needsNativeTermination,
          preserveOccupancy: needsNativeTermination,
        });
        if (needsNativeTermination && !closed) {
          startOutputLimitInterrupt(session, turn);
        }
        return;
      }
      turn.assistantText += params.delta;
      emitRaw(session, turn.id, 'message.delta', { text: params.delta });
      return;
    }

    if (method === 'item/started' || method === 'item/completed') {
      const toolInfo = classifyUnsupportedToolEvent(method, params);
      if (!toolInfo) {
        return;
      }
      if (toolInfo.item_id) {
        const dedupKey = `${method}\0${toolInfo.item_id}`;
        if (!recordDedupKey(turn, dedupKey)) {
          return;
        }
      }
      resetIdleTimer(session, turn);
      emitUnsupportedTool(session, turn.id, toolInfo);
      return;
    }

    const toolNotif = classifyUnsupportedToolEvent(method, params);
    if (toolNotif) {
      resetIdleTimer(session, turn);
      emitUnsupportedTool(session, turn.id, toolNotif);
      return;
    }

    if (method === 'error') {
      const willRetry = params.willRetry === true;
      const normalized = normalizeTurnError(params.error, { willRetry });
      if (willRetry) {
        resetIdleTimer(session, turn);
        if (turn.retryNotifications < effectiveLimits.maxRetryNotificationsPerTurn) {
          turn.retryNotifications += 1;
          emitRaw(session, turn.id, 'codex.turn_retry', {
            code: normalized.code,
            reason: normalized.reason,
            retryable: true,
            will_retry: true,
            quota: normalized.quota,
          });
        }
        return;
      }
      finalizeTurn(session, turn, {
        status: 'error',
        outcome: normalized.outcome,
        error: {
          code: normalized.code,
          message: normalized.message,
          retryable: normalized.retryable,
        },
        reason: normalized.reason,
      });
      return;
    }

    if (method === 'turn/completed') {
      let validated;
      try {
        validated = validateTurnPayload(params.turn);
      } catch {
        finalizeTurn(session, turn, {
          status: 'error',
          outcome: 'upstream_error',
          error: {
            code: 'provider_unavailable',
            message: 'Upstream turn completed with an invalid status.',
            retryable: false,
          },
          reason: 'invalid_turn_status',
        });
        return;
      }

      const isMatchingTerminal = Boolean(
        turn.nativeTurnId &&
        validated.turnId === turn.nativeTurnId &&
        (
          validated.status === 'completed' ||
          validated.status === 'interrupted' ||
          validated.status === 'failed'
        ),
      );
      const clearedCancelUncertainty = isMatchingTerminal
        ? clearSessionUncertainty(
          session,
          turn,
          'ordinary_cancel_terminal',
          validated.turnId,
        )
        : false;

      if (validated.status === 'completed') {
        if (turn.assistantText.length === 0) {
          finalizeTurn(session, turn, {
            status: 'error',
            outcome: 'empty_output',
            error: {
              code: 'empty_output',
              message: 'Upstream model finished without producing visible output.',
              retryable: false,
            },
          });
        } else {
          finalizeTurn(session, turn, {
            status: 'completed',
            outcome: 'completed',
          });
        }
        if (clearedCancelUncertainty) {
          emitRaw(session, turn.id, 'codex.turn_reconciled', {
            native_status: validated.status,
            outcome: turn.outcome,
            thread_uncertain: session.threadUncertain,
          });
        }
        return;
      }

      if (validated.status === 'interrupted') {
        finalizeTurn(session, turn, {
          status: 'cancelled',
          outcome: 'cancelled',
          reason: 'interrupted',
        });
        if (clearedCancelUncertainty) {
          emitRaw(session, turn.id, 'codex.turn_reconciled', {
            native_status: validated.status,
            outcome: turn.outcome,
            thread_uncertain: session.threadUncertain,
          });
        }
        return;
      }

      if (validated.status === 'failed') {
        const normalized = normalizeTurnError(validated.error, { willRetry: false });
        finalizeTurn(session, turn, {
          status: 'error',
          outcome: normalized.outcome,
          error: {
            code: normalized.code,
            message: normalized.message,
            retryable: normalized.retryable,
          },
          reason: normalized.reason,
        });
        if (clearedCancelUncertainty) {
          emitRaw(session, turn.id, 'codex.turn_reconciled', {
            native_status: validated.status,
            outcome: turn.outcome,
            thread_uncertain: session.threadUncertain,
          });
        }
        return;
      }

      finalizeTurn(session, turn, {
        status: 'error',
        outcome: 'upstream_error',
        error: {
          code: 'provider_unavailable',
          message: 'Upstream turn completed with a non-terminal status.',
          retryable: false,
        },
        reason: 'invalid_turn_status',
      });
    }
  };

  const bufferEarlyNotification = (session, threadId, method, params) => {
    const activeTurnId = session.activeTurnId;
    if (!activeTurnId) {
      return;
    }
    const activeTurn = session.turns.get(activeTurnId);
    if (!activeTurn || activeTurn.status !== 'submitting') {
      return;
    }
    let buf = earlyBuffers.get(threadId);
    if (!buf) {
      buf = { items: [], bytes: 0 };
      earlyBuffers.set(threadId, buf);
    }
    const itemBytes = estimatePayloadBytes(params);
    if (
      buf.items.length >= effectiveLimits.maxEarlyNotificationsPerThread ||
      buf.bytes + itemBytes > effectiveLimits.maxEarlyNotificationBytes
    ) {
      earlyBuffers.delete(threadId);
      lockSessionUncertainty(session, {
        reason: 'early_buffer_overflow',
        turnId: activeTurn.id,
        nativeTurnId: activeTurn.nativeTurnId,
        clearableBy: 'none',
      });
      finalizeTurn(session, activeTurn, {
        status: 'uncertain',
        outcome: 'upstream_error',
        error: {
          code: 'provider_unavailable',
          message: 'Too many early notifications arrived before turn acknowledgment.',
          retryable: false,
        },
        reason: 'early_buffer_overflow',
        cancellationUnknown: true,
      });
      return;
    }
    buf.items.push({ method, params });
    buf.bytes += itemBytes;
  };

  const extractNotificationTurnId = (method, params) => {
    if (method === 'turn/started' || method === 'turn/completed') {
      return isPlainObject(params.turn) && typeof params.turn.id === 'string'
        ? params.turn.id
        : null;
    }
    return typeof params.turnId === 'string' ? params.turnId : null;
  };

  const handleNotification = (frame) => {
    const { method } = frame;
    if (frame.params !== undefined && frame.params !== null && !isPlainObject(frame.params)) {
      emitRaw(null, null, 'codex.protocol_error', {
        code: 'invalid_frame',
        message: 'Notification params must be an object.',
      });
      return;
    }
    const params = frame.params ?? {};

    if (method === 'account/rateLimits/updated') {
      const normalized = normalizeRateLimitSnapshot(params);
      if (normalized) {
        emitRaw(null, null, 'codex.rate_limits', { rate_limits: normalized });
      }
      return;
    }

    const threadId = typeof params.threadId === 'string' ? params.threadId : null;
    if (!threadId) {
      const toolInfo = classifyUnsupportedToolEvent(method, params);
      if (toolInfo) {
        emitUnsupportedTool(null, null, toolInfo);
      }
      return;
    }

    const sessionId = threadToSession.get(threadId);
    if (!sessionId) {
      // Unknown thread: do not retain state.
      return;
    }
    const session = sessions.get(sessionId);
    if (!session) {
      threadToSession.delete(threadId);
      return;
    }

    const nativeTurnId = extractNotificationTurnId(method, params);
    if (nativeTurnId) {
      const existingTurn = turnByNativeKey.get(turnKey(threadId, nativeTurnId));
      if (existingTurn) {
        processTurnNotification(session, existingTurn, method, params);
        return;
      }
      // Might be an early notification arriving before turn/start response.
      bufferEarlyNotification(session, threadId, method, params);
      return;
    }

    const toolInfo = classifyUnsupportedToolEvent(method, params);
    if (toolInfo) {
      emitUnsupportedTool(session, session.activeTurnId, toolInfo);
    }
  };

  const handleServerRequest = (frame) => {
    const denial = buildServerRequestDenial(frame);
    if (!denial) {
      emitRaw(null, null, 'codex.protocol_error', {
        code: 'invalid_frame',
        message: 'Server-initiated request had an invalid ID.',
      });
      return;
    }
    try {
      writeFrame(denial.response);
    } catch {
      // Transport may already be closing.
    }
    emitRaw(null, null, 'codex.server_request_denied', {
      method: denial.safeMethod,
      upstream_prevention_proven: false,
    });
  };

  const handleResponse = (frame) => {
    const hasResult = Object.prototype.hasOwnProperty.call(frame, 'result');
    const hasError = Object.prototype.hasOwnProperty.call(frame, 'error');
    if (hasResult === hasError) {
      emitRaw(null, null, 'codex.protocol_error', {
        code: 'invalid_frame',
        message: 'Response frame must contain exactly one of result or error.',
      });
      return;
    }
    if (typeof frame.id !== 'number' || !Number.isSafeInteger(frame.id)) {
      emitRaw(null, null, 'codex.protocol_error', {
        code: 'unknown_response_id',
        message: 'Response frame contained an invalid correlation ID.',
      });
      return;
    }
    const pending = pendingRequests.get(frame.id);
    if (!pending) {
      emitRaw(null, null, 'codex.protocol_error', {
        code: 'unknown_response_id',
        message: 'Response frame did not match any pending request.',
      });
      return;
    }
    pendingRequests.delete(frame.id);
    clearTimeout(pending.timer);
    if (hasError) {
      pending.reject(normalizeJsonRpcError(frame.error));
    } else {
      pending.resolve(frame.result);
    }
  };

  const handleFrame = (frame) => {
    if (
      Object.prototype.hasOwnProperty.call(frame, 'jsonrpc') &&
      frame.jsonrpc !== '2.0'
    ) {
      emitRaw(null, null, 'codex.protocol_error', {
        code: 'invalid_frame',
        message: 'Unsupported JSON-RPC version field.',
      });
      return;
    }

    const hasMethod = typeof frame.method === 'string';
    const hasId = Object.prototype.hasOwnProperty.call(frame, 'id');
    const hasResult = Object.prototype.hasOwnProperty.call(frame, 'result');
    const hasError = Object.prototype.hasOwnProperty.call(frame, 'error');

    if (hasMethod && hasId) {
      handleServerRequest(frame);
      return;
    }
    if (hasMethod && !hasId) {
      handleNotification(frame);
      return;
    }
    if (!hasMethod && hasId && (hasResult || hasError)) {
      handleResponse(frame);
      return;
    }
    emitRaw(null, null, 'codex.protocol_error', {
      code: 'invalid_frame',
      message: 'Unrecognized JSON-RPC frame structure.',
    });
  };

  const teardown = (reason, errMessage = 'Codex transport closed.') => {
    if (closed) {
      return;
    }
    closed = true;
    state = 'closed';
    closeInfo = Object.freeze({
      closed: true,
      reason,
      message: errMessage,
    });

    if (listenersAttached) {
      listenersAttached = false;
      transport.stdout.removeListener('data', onStdoutData);
      transport.stdout.removeListener('end', onStdoutEnd);
      transport.stdout.removeListener('close', onStdoutClose);
      transport.stdout.removeListener('error', onStdoutError);
      transport.removeListener('exit', onTransportExit);
      transport.removeListener('close', onTransportClose);
      transport.removeListener('error', onTransportError);
    }

    earlyBuffers.clear();
    pendingSessionStarts.clear();
    pendingThreadResumes.clear();

    const failErr = new BrainError('provider_unavailable', errMessage, 502, false);
    failErr.reason = reason;

    const pendingEntries = Array.from(pendingRequests.values());
    pendingRequests.clear();
    for (const entry of pendingEntries) {
      clearTimeout(entry.timer);
      entry.reject(failErr);
    }

    for (const session of sessions.values()) {
      for (const turn of session.turns.values()) {
        if (!turn.finalized) {
          lockSessionUncertainty(session, {
            reason,
            turnId: turn.id,
            nativeTurnId: turn.nativeTurnId,
            clearableBy: 'none',
          });
          finalizeTurn(session, turn, {
            status: 'uncertain',
            outcome: 'upstream_error',
            error: {
              code: 'provider_unavailable',
              message: errMessage,
              retryable: false,
            },
            reason,
            cancellationUnknown: true,
          });
        } else if (turn.awaitingNativeTerminal) {
          lockSessionUncertainty(session, {
            reason,
            turnId: turn.id,
            nativeTurnId: turn.nativeTurnId,
            clearableBy: 'none',
          });
          turn.awaitingNativeTerminal = false;
          if (turn.nativeTerminalDeferred) {
            turn.nativeTerminalDeferred.resolve({
              confirmed: false,
              native_status: null,
              reason,
            });
          }
        }
      }
    }

    closedDeferred.resolve(closeInfo);
  };

  const onStdoutData = (chunk) => {
    if (closed) {
      return;
    }
    let frames;
    try {
      frames = decoder.push(chunk);
    } catch (err) {
      const reason = err.frameReason ?? 'frame_error';
      emitRaw(null, null, 'codex.protocol_error', {
        code: reason,
        message: err.message,
      });
      teardown(reason, err.message);
      return;
    }
    for (const frame of frames) {
      if (closed) {
        break;
      }
      handleFrame(frame);
    }
  };

  const onStdoutEnd = () => {
    if (closed) {
      return;
    }
    try {
      decoder.finish();
    } catch (err) {
      const reason = err.frameReason ?? 'partial_frame';
      emitRaw(null, null, 'codex.protocol_error', {
        code: reason,
        message: err.message,
      });
      teardown(reason, err.message);
      return;
    }
    teardown('stdout_end', 'Codex stdout ended.');
  };

  const onStdoutClose = () => {
    teardown('stdout_close', 'Codex stdout closed.');
  };

  const onStdoutError = () => {
    teardown('stdout_error', 'Codex stdout error.');
  };

  const onTransportExit = () => {
    teardown('process_exit', 'Codex transport exited.');
  };

  const onTransportClose = () => {
    teardown('process_close', 'Codex transport closed.');
  };

  const onTransportError = () => {
    teardown('process_error', 'Codex transport encountered an error.');
  };

  const attachListeners = () => {
    if (listenersAttached || closed) {
      return;
    }
    listenersAttached = true;
    transport.stdout.on('data', onStdoutData);
    transport.stdout.on('end', onStdoutEnd);
    transport.stdout.on('close', onStdoutClose);
    transport.stdout.on('error', onStdoutError);
    transport.on('exit', onTransportExit);
    transport.on('close', onTransportClose);
    transport.on('error', onTransportError);
  };

  const requireReady = () => {
    if (closed) {
      throw new BrainError(
        'provider_unavailable',
        'Codex transport is closed.',
        502,
        false,
      );
    }
    if (state !== 'ready') {
      throw new BrainError(
        'invalid_request',
        'Codex bridge must complete initialize() before this operation.',
        409,
        false,
      );
    }
  };

  const deleteSessionRecords = (sessionId, session) => {
    sessions.delete(sessionId);
    threadToSession.delete(session.threadId);
    earlyBuffers.delete(session.threadId);
    for (const turn of session.turns.values()) {
      if (turn.nativeTurnId) {
        turnByNativeKey.delete(turnKey(session.threadId, turn.nativeTurnId));
      }
    }
  };

  const evictIdleSessionIfFull = () => {
    while (sessions.size + pendingSessionStarts.size >= effectiveLimits.maxSessions) {
      let victimId = null;
      let victimAt = Infinity;
      for (const [id, candidate] of sessions.entries()) {
        if (
          candidate.activeTurnId === null &&
          !candidate.threadUncertain &&
          candidate.lastAccessAt < victimAt
        ) {
          victimAt = candidate.lastAccessAt;
          victimId = id;
        }
      }
      if (!victimId) {
        throw new BrainError(
          'rate_limited',
          'Maximum session capacity reached.',
          503,
          true,
        );
      }
      const victim = sessions.get(victimId);
      deleteSessionRecords(victimId, victim);
    }
  };

  const pruneTurns = (session) => {
    while (session.turnOrder.length >= effectiveLimits.maxRetainedTurnsPerSession) {
      const idx = session.turnOrder.findIndex((id) => {
        const candidate = session.turns.get(id);
        return candidate && isTerminalStatus(candidate.status) && !candidate.awaitingNativeTerminal;
      });
      if (idx === -1) {
        break;
      }
      const [evictedId] = session.turnOrder.splice(idx, 1);
      const evicted = session.turns.get(evictedId);
      session.turns.delete(evictedId);
      if (evicted && evicted.nativeTurnId) {
        turnByNativeKey.delete(turnKey(session.threadId, evicted.nativeTurnId));
      }
    }
  };

  const releaseSessionReservation = (entry) => {
    if (pendingSessionStarts.get(entry.sessionId) === entry) {
      pendingSessionStarts.delete(entry.sessionId);
    }
    if (
      entry.requestedThreadId !== null &&
      pendingThreadResumes.get(entry.requestedThreadId) === entry
    ) {
      pendingThreadResumes.delete(entry.requestedThreadId);
    }
  };

  const registerSessionAtomic = (sessionId, threadId, reservationEntry) => {
    if (closed) {
      throw new BrainError(
        'provider_unavailable',
        'Codex transport is closed.',
        502,
        false,
      );
    }
    if (sessions.has(sessionId)) {
      throw new BrainError(
        'turn_conflict',
        'sessionId is already registered.',
        409,
        false,
      );
    }
    if (threadToSession.has(threadId)) {
      throw new BrainError(
        'turn_conflict',
        'Thread ID is already bound to another session.',
        409,
        false,
      );
    }
    const reservedResumeOwner = pendingThreadResumes.get(threadId);
    if (reservedResumeOwner && reservedResumeOwner !== reservationEntry) {
      throw new BrainError(
        'turn_conflict',
        'Thread ID is already reserved by another in-flight resume.',
        409,
        false,
      );
    }
    if (sessions.size >= effectiveLimits.maxSessions) {
      throw new BrainError(
        'rate_limited',
        'Maximum session capacity reached.',
        503,
        true,
      );
    }
    const now = clock();
    const session = {
      id: sessionId,
      threadId,
      createdAtMs: now,
      lastAccessAt: now,
      lastEventId: 0,
      activeTurnId: null,
      threadUncertain: false,
      uncertainty: null,
      turns: new Map(),
      turnOrder: [],
    };
    sessions.set(sessionId, session);
    threadToSession.set(threadId, sessionId);
    return session;
  };

  const runReservedSessionOp = (sessionId, kind, requestedThreadId, method, params) => {
    const deferred = createDeferred();
    const entry = {
      sessionId,
      kind,
      requestedThreadId,
      promise: deferred.promise,
    };
    pendingSessionStarts.set(sessionId, entry);
    if (requestedThreadId !== null) {
      pendingThreadResumes.set(requestedThreadId, entry);
    }

    let requestPromise;
    try {
      requestPromise = sendRequest(method, params);
    } catch (err) {
      releaseSessionReservation(entry);
      deferred.reject(err);
      return deferred.promise;
    }

    requestPromise.then(
      (result) => {
        try {
          if (closed) {
            throw new BrainError(
              'provider_unavailable',
              'Codex transport is closed.',
              502,
              false,
            );
          }
          const { threadId } = validateThreadResponse(result);
          const session = registerSessionAtomic(sessionId, threadId, entry);
          releaseSessionReservation(entry);
          deferred.resolve(
            Object.freeze({
              session_id: session.id,
              thread_id: session.threadId,
              duplicate: false,
            }),
          );
        } catch (err) {
          releaseSessionReservation(entry);
          deferred.reject(err);
        }
      },
      (err) => {
        releaseSessionReservation(entry);
        deferred.reject(err);
      },
    );

    return deferred.promise;
  };

  const startOutputLimitInterrupt = (session, turn) => {
    if (!turn.nativeTurnId || closed || !turn.awaitingNativeTerminal) {
      return;
    }
    if (turn.interruptPromise) {
      return;
    }
    turn.cancelRequested = true;
    const timeoutMs = effectiveLimits.interruptTimeoutMs;

    turn.interruptPromise = (async () => {
      let ackError = null;
      const interruptReq = sendRequest(
        'turn/interrupt',
        buildTurnInterruptParams(session.threadId, turn.nativeTurnId),
        timeoutMs,
      ).then(
        () => {
          turn.interruptAcked = true;
        },
        (err) => {
          ackError = err;
        },
      );

      let timer = null;
      const timeoutPromise = new Promise((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeoutMs);
        if (typeof timer.unref === 'function') {
          timer.unref();
        }
      });

      const raceResult = await Promise.race([
        turn.nativeTerminalDeferred.promise.then((res) => ({ kind: 'native_terminal', res })),
        interruptReq.then(() =>
          ackError
            ? { kind: 'ack_error', err: ackError }
            : turn.nativeTerminalDeferred.promise.then((res) => ({ kind: 'native_terminal', res })),
        ),
        timeoutPromise.then(() => ({ kind: 'timeout' })),
      ]);

      if (timer !== null) {
        clearTimeout(timer);
      }

      if (raceResult.kind === 'native_terminal') {
        if (raceResult.res.confirmed) {
          return Object.freeze({
            session_id: session.id,
            turn_id: turn.id,
            native_turn_id: turn.nativeTurnId,
            status: turn.status,
            native_status: raceResult.res.native_status,
            cancelled: raceResult.res.native_status === 'interrupted',
            outcome: turn.outcome,
            acked: turn.interruptAcked,
            already_terminal: true,
            uncertain: false,
            cancellation_unknown: false,
          });
        }
        return Object.freeze({
          session_id: session.id,
          turn_id: turn.id,
          native_turn_id: turn.nativeTurnId,
          status: 'unknown',
          native_status: null,
          cancelled: false,
          outcome: turn.outcome,
          acked: turn.interruptAcked,
          already_terminal: true,
          uncertain: true,
          cancellation_unknown: true,
          error: Object.freeze({
            code: 'provider_unavailable',
            message: 'Transport closed before native turn termination was confirmed.',
            retryable: false,
          }),
        });
      }

      if (turn.nativeTerminalConfirmed) {
        return Object.freeze({
          session_id: session.id,
          turn_id: turn.id,
          native_turn_id: turn.nativeTurnId,
          status: turn.status,
          native_status: turn.nativeTerminalStatus,
          cancelled: turn.nativeTerminalStatus === 'interrupted',
          outcome: turn.outcome,
          acked: turn.interruptAcked,
          already_terminal: true,
          uncertain: false,
          cancellation_unknown: false,
        });
      }

      if (raceResult.kind === 'ack_error' && !raceResult.err?.timedOut) {
        lockSessionUncertainty(session, {
          reason: 'output_limit_interrupt_failed',
          turnId: turn.id,
          nativeTurnId: turn.nativeTurnId,
          clearableBy: 'output_limit_terminal',
        });
        const safeErr = Object.freeze({
          code: raceResult.err instanceof BrainError ? raceResult.err.code : 'provider_unavailable',
          message: 'Failed to interrupt turn after output limit exceeded.',
          retryable: false,
        });
        turn.interruptError = safeErr;
        emitRaw(session, turn.id, 'codex.interrupt_unconfirmed', {
          reason: 'interrupt_failed',
          code: safeErr.code,
          message: safeErr.message,
          acked: false,
          cancellation_unknown: true,
          thread_uncertain: true,
        });
        return Object.freeze({
          session_id: session.id,
          turn_id: turn.id,
          native_turn_id: turn.nativeTurnId,
          status: 'unknown',
          native_status: null,
          cancelled: false,
          outcome: raceResult.err?.outcome ?? 'upstream_error',
          acked: false,
          already_terminal: true,
          uncertain: true,
          cancellation_unknown: true,
          error: safeErr,
        });
      }

      lockSessionUncertainty(session, {
        reason: turn.interruptAcked ? 'output_limit_terminal_timeout' : 'output_limit_interrupt_timeout',
        turnId: turn.id,
        nativeTurnId: turn.nativeTurnId,
        clearableBy: 'output_limit_terminal',
      });
      turn.interruptTimedOut = true;
      emitRaw(session, turn.id, 'codex.interrupt_unconfirmed', {
        reason: turn.interruptAcked ? 'terminal_timeout' : 'interrupt_timeout',
        code: 'provider_unavailable',
        message: 'Timed out waiting for native turn termination after output limit exceeded.',
        acked: turn.interruptAcked,
        cancellation_unknown: true,
        thread_uncertain: true,
      });
      return Object.freeze({
        session_id: session.id,
        turn_id: turn.id,
        native_turn_id: turn.nativeTurnId,
        status: 'unknown',
        native_status: null,
        cancelled: false,
        outcome: 'timeout_total',
        acked: turn.interruptAcked,
        already_terminal: true,
        uncertain: true,
        cancellation_unknown: true,
      });
    })();
  };

  const sendInterruptInternal = async (session, turn, timeoutMs) => {
    if (turn.finalized) {
      if (turn.nativeTerminalConfirmed) {
        return Object.freeze({
          session_id: session.id,
          turn_id: turn.id,
          native_turn_id: turn.nativeTurnId,
          status: turn.status === 'uncertain' ? 'unknown' : turn.status,
          native_status: turn.nativeTerminalStatus,
          cancelled: turn.nativeTerminalStatus === 'interrupted' || turn.status === 'cancelled',
          outcome: turn.outcome,
          acked: turn.interruptAcked,
          already_terminal: true,
          uncertain: false,
          cancellation_unknown: false,
        });
      }
      if (turn.awaitingNativeTerminal) {
        if (turn.interruptPromise) {
          return turn.interruptPromise;
        }
        if (closed) {
          return Object.freeze({
            session_id: session.id,
            turn_id: turn.id,
            native_turn_id: turn.nativeTurnId,
            status: 'unknown',
            native_status: null,
            cancelled: false,
            outcome: turn.outcome,
            acked: turn.interruptAcked,
            already_terminal: true,
            uncertain: true,
            cancellation_unknown: true,
          });
        }
        startOutputLimitInterrupt(session, turn);
        return turn.interruptPromise;
      }
      if (
        turn.outcome === 'output_limit_exceeded' &&
        turn.nativeTurnId &&
        !turn.nativeTerminalConfirmed
      ) {
        return Object.freeze({
          session_id: session.id,
          turn_id: turn.id,
          native_turn_id: turn.nativeTurnId,
          status: 'unknown',
          native_status: null,
          cancelled: false,
          outcome: turn.outcome,
          acked: turn.interruptAcked,
          already_terminal: true,
          uncertain: true,
          cancellation_unknown: true,
        });
      }
      return Object.freeze({
        session_id: session.id,
        turn_id: turn.id,
        native_turn_id: turn.nativeTurnId,
        status: turn.status === 'uncertain' ? 'unknown' : turn.status,
        cancelled: turn.status === 'cancelled',
        outcome: turn.outcome,
        acked: turn.interruptAcked,
        already_terminal: true,
        uncertain: turn.status === 'uncertain',
        cancellation_unknown: turn.status === 'uncertain',
      });
    }

    turn.cancelRequested = true;

    if (!turn.nativeTurnId) {
      // Wait for turn/start to either produce nativeTurnId or fail.
      const res = await turn.completionDeferred.promise;
      return Object.freeze({
        ...res,
        status: res.status === 'uncertain' ? 'unknown' : res.status,
        acked: turn.interruptAcked,
      });
    }

    if (!turn.interruptPromise) {
      turn.interruptPromise = (async () => {
        let ackError = null;
        const interruptReq = sendRequest(
          'turn/interrupt',
          buildTurnInterruptParams(session.threadId, turn.nativeTurnId),
          timeoutMs,
        ).then(
          () => {
            turn.interruptAcked = true;
          },
          (err) => {
            ackError = err;
          },
        );

        let timer = null;
        const timeoutPromise = new Promise((resolve) => {
          timer = setTimeout(() => resolve('timeout'), timeoutMs);
          if (typeof timer.unref === 'function') {
            timer.unref();
          }
        });

        // Wait for authoritative turn/completed (or teardown/timeout).
        // Interrupt ACK alone NEVER confirms cancellation.
        const outcome = await Promise.race([
          turn.completionDeferred.promise.then((res) => ({ kind: 'final', res })),
          interruptReq.then(() =>
            ackError
              ? { kind: 'ack_error', err: ackError }
              : turn.completionDeferred.promise.then((res) => ({ kind: 'final', res })),
          ),
          timeoutPromise.then(() => ({ kind: 'timeout' })),
        ]);

        if (timer !== null) {
          clearTimeout(timer);
        }

        if (outcome.kind === 'final') {
          return Object.freeze({
            ...outcome.res,
            status: outcome.res.status === 'uncertain' ? 'unknown' : outcome.res.status,
            acked: turn.interruptAcked,
            already_terminal: false,
          });
        }

        if (turn.finalized) {
          const finalRes = await turn.completionDeferred.promise;
          return Object.freeze({
            ...finalRes,
            status: finalRes.status === 'uncertain' ? 'unknown' : finalRes.status,
            acked: turn.interruptAcked,
            already_terminal: false,
          });
        }

        if (outcome.kind === 'ack_error' && !outcome.err?.timedOut) {
          lockSessionUncertainty(session, {
            reason: 'interrupt_failed',
            turnId: turn.id,
            nativeTurnId: turn.nativeTurnId,
            clearableBy: 'ordinary_cancel_terminal',
          });
          return Object.freeze({
            session_id: session.id,
            turn_id: turn.id,
            native_turn_id: turn.nativeTurnId,
            status: 'unknown',
            cancelled: false,
            outcome: outcome.err?.outcome ?? 'upstream_error',
            acked: false,
            cancellation_unknown: true,
            error: Object.freeze({
              code: outcome.err instanceof BrainError ? outcome.err.code : 'provider_unavailable',
              message: 'Failed to request turn interruption.',
              retryable: false,
            }),
          });
        }

        lockSessionUncertainty(session, {
          reason: turn.interruptAcked ? 'terminal_timeout' : 'interrupt_timeout',
          turnId: turn.id,
          nativeTurnId: turn.nativeTurnId,
          clearableBy: 'ordinary_cancel_terminal',
        });
        return Object.freeze({
          session_id: session.id,
          turn_id: turn.id,
          native_turn_id: turn.nativeTurnId,
          status: 'unknown',
          cancelled: false,
          outcome: 'timeout_total',
          acked: turn.interruptAcked,
          cancellation_unknown: true,
        });
      })();
    }

    return turn.interruptPromise;
  };

  return Object.freeze({
    get state() {
      return state;
    },

    get closed() {
      return closed;
    },

    get whenClosed() {
      return closedDeferred.promise;
    },

    get serverInfo() {
      return serverInfo;
    },

    async initialize() {
      if (closed) {
        throw new BrainError(
          'provider_unavailable',
          'Codex transport is closed and will not auto-restart.',
          502,
          false,
        );
      }
      if (state === 'ready') {
        return serverInfo;
      }
      if (initPromise) {
        return initPromise;
      }

      state = 'initializing';
      attachListeners();

      initPromise = (async () => {
        try {
          const result = await sendRequest('initialize', validatedInitParams);
          serverInfo = validateInitializeResponse(result);
          if (closed) {
            throw new BrainError('provider_unavailable', 'Codex transport closed during initialize.', 502, false);
          }
          sendNotification('initialized');
          state = 'ready';
          return serverInfo;
        } catch (err) {
          teardown('initialize_failed', 'Codex initialize handshake failed.');
          throw err;
        }
      })();

      return initPromise;
    },

    async startSession(input) {
      requireReady();
      assertOnlyAllowedKeys(input, START_SESSION_KEYS, 'startSession');
      if (!isValidClientId(input.sessionId)) {
        throw new BrainError('invalid_request', 'Invalid sessionId format.', 400, false);
      }
      const existing = sessions.get(input.sessionId);
      if (existing) {
        existing.lastAccessAt = clock();
        return Object.freeze({
          session_id: existing.id,
          thread_id: existing.threadId,
          duplicate: true,
        });
      }
      const inflight = pendingSessionStarts.get(input.sessionId);
      if (inflight) {
        if (inflight.kind !== 'start') {
          throw new BrainError(
            'turn_conflict',
            'sessionId already has a different session operation in flight.',
            409,
            false,
          );
        }
        const resolved = await inflight.promise;
        return Object.freeze({
          session_id: resolved.session_id,
          thread_id: resolved.thread_id,
          duplicate: true,
        });
      }
      if (pendingRequests.size >= effectiveLimits.maxPendingRequests) {
        const busyErr = new BrainError('rate_limited', 'Too many pending upstream requests.', 429, true);
        busyErr.notSent = true;
        throw busyErr;
      }
      evictIdleSessionIfFull();
      return runReservedSessionOp(
        input.sessionId,
        'start',
        null,
        'thread/start',
        buildThreadStartParams(),
      );
    },

    async resumeSession(input) {
      requireReady();
      assertOnlyAllowedKeys(input, RESUME_SESSION_KEYS, 'resumeSession');
      if (!isValidClientId(input.sessionId)) {
        throw new BrainError('invalid_request', 'Invalid sessionId format.', 400, false);
      }
      const params = buildThreadResumeParams(input.threadId);
      const existing = sessions.get(input.sessionId);
      if (existing) {
        if (existing.threadId !== params.threadId) {
          throw new BrainError(
            'turn_conflict',
            'sessionId is already bound to a different threadId.',
            409,
            false,
          );
        }
        existing.lastAccessAt = clock();
        return Object.freeze({
          session_id: existing.id,
          thread_id: existing.threadId,
          duplicate: true,
        });
      }
      const inflight = pendingSessionStarts.get(input.sessionId);
      if (inflight) {
        if (inflight.kind !== 'resume' || inflight.requestedThreadId !== params.threadId) {
          throw new BrainError(
            'turn_conflict',
            'sessionId already has a different session operation in flight.',
            409,
            false,
          );
        }
        const resolved = await inflight.promise;
        return Object.freeze({
          session_id: resolved.session_id,
          thread_id: resolved.thread_id,
          duplicate: true,
        });
      }
      if (threadToSession.has(params.threadId) || pendingThreadResumes.has(params.threadId)) {
        throw new BrainError(
          'turn_conflict',
          'threadId is already bound to another session.',
          409,
          false,
        );
      }
      if (pendingRequests.size >= effectiveLimits.maxPendingRequests) {
        const busyErr = new BrainError('rate_limited', 'Too many pending upstream requests.', 429, true);
        busyErr.notSent = true;
        throw busyErr;
      }
      evictIdleSessionIfFull();
      return runReservedSessionOp(
        input.sessionId,
        'resume',
        params.threadId,
        'thread/resume',
        params,
      );
    },

    async submitTurn(input) {
      requireReady();
      assertOnlyAllowedKeys(input, SUBMIT_TURN_KEYS, 'submitTurn');
      if (!isValidClientId(input.sessionId)) {
        throw new BrainError('invalid_request', 'Invalid sessionId format.', 400, false);
      }
      if (!isValidClientId(input.turnId)) {
        throw new BrainError('invalid_request', 'Invalid turnId format.', 400, false);
      }
      const session = sessions.get(input.sessionId);
      if (!session) {
        throw new BrainError('session_not_found', 'Session was not found.', 404, false);
      }
      session.lastAccessAt = clock();

      const params = buildTurnStartParams(
        session.threadId,
        input.text,
        effectiveLimits.maxInputLength,
      );
      const trimmed = params.input[0].text;

      const existing = session.turns.get(input.turnId);
      if (existing) {
        if (existing.userText !== trimmed) {
          throw new BrainError(
            'turn_conflict',
            'turnId was already used with a different request body.',
            409,
            false,
          );
        }
        // Idempotent dedup: NEVER blind-replay a previously sent or uncertain turn.
        return Object.freeze({
          duplicate: true,
          turn: buildTurnSummary(session, existing),
          completion: existing.completionDeferred.promise,
        });
      }

      if (session.threadUncertain) {
        throw new BrainError(
          'turn_conflict',
          'Session thread has an uncertain prior turn and will not replay.',
          409,
          false,
        );
      }
      if (session.activeTurnId !== null) {
        throw new BrainError(
          'turn_conflict',
          'Another turn is already active in this session.',
          409,
          true,
        );
      }

      pruneTurns(session);

      const turn = {
        id: input.turnId,
        userText: trimmed,
        nativeTurnId: null,
        status: 'submitting',
        outcome: null,
        accepted: false,
        assistantText: '',
        error: null,
        startedAtMs: clock(),
        completedAtMs: null,
        firstVisibleMs: null,
        lastEventId: session.lastEventId,
        sawNativeStarted: false,
        cancelRequested: false,
        interruptAcked: false,
        interruptPromise: null,
        retryNotifications: 0,
        seenDedupKeys: new Set(),
        totalTimer: null,
        idleTimer: null,
        finalized: false,
        awaitingNativeTerminal: false,
        nativeTerminalConfirmed: false,
        nativeTerminalStatus: null,
        interruptError: null,
        interruptTimedOut: false,
        nativeTerminalDeferred: null,
        completionDeferred: createDeferred(),
      };

      session.turns.set(turn.id, turn);
      session.turnOrder.push(turn.id);
      session.activeTurnId = turn.id;

      emitRaw(session, turn.id, 'turn.started', {});
      startTurnTimers(session, turn);

      let result;
      try {
        result = await sendRequest('turn/start', params);
      } catch (err) {
        earlyBuffers.delete(session.threadId);
        if (turn.finalized) {
          return Object.freeze({
            duplicate: false,
            turn: buildTurnSummary(session, turn),
            completion: turn.completionDeferred.promise,
          });
        }
        const explicitlyRejected = err?.notSent === true || typeof err?.rpcCode === 'number';
        const isUncertain = !explicitlyRejected;
        if (isUncertain) {
          lockSessionUncertainty(session, {
            reason: err?.timedOut ? 'submit_timeout' : 'transport_closed',
            turnId: turn.id,
            nativeTurnId: null,
            clearableBy: 'none',
          });
          finalizeTurn(session, turn, {
            status: 'uncertain',
            outcome: err?.outcome ?? 'upstream_error',
            error: {
              code: 'provider_unavailable',
              message: 'Turn submission outcome is unknown.',
              retryable: false,
            },
            reason: err?.timedOut ? 'submit_timeout' : 'transport_closed',
            cancellationUnknown: true,
          });
        } else {
          finalizeTurn(session, turn, {
            status: 'error',
            outcome: 'upstream_error',
            error: {
              code: err instanceof BrainError ? err.code : 'provider_unavailable',
              message: 'Upstream rejected turn submission.',
              retryable: false,
            },
          });
        }
        return Object.freeze({
          duplicate: false,
          turn: buildTurnSummary(session, turn),
          completion: turn.completionDeferred.promise,
        });
      }

      if (turn.finalized) {
        earlyBuffers.delete(session.threadId);
        return Object.freeze({
          duplicate: false,
          turn: buildTurnSummary(session, turn),
          completion: turn.completionDeferred.promise,
        });
      }

      let validatedTurn;
      try {
        validatedTurn = validateTurnPayload(result?.turn);
      } catch {
        earlyBuffers.delete(session.threadId);
        lockSessionUncertainty(session, {
          reason: 'invalid_turn_start_response',
          turnId: turn.id,
          nativeTurnId: null,
          clearableBy: 'none',
        });
        finalizeTurn(session, turn, {
          status: 'uncertain',
          outcome: 'upstream_error',
          error: {
            code: 'provider_unavailable',
            message: 'Upstream returned an invalid turn/start response.',
            retryable: false,
          },
          reason: 'invalid_turn_start_response',
          cancellationUnknown: true,
        });
        return Object.freeze({
          duplicate: false,
          turn: buildTurnSummary(session, turn),
          completion: turn.completionDeferred.promise,
        });
      }

      turn.nativeTurnId = validatedTurn.turnId;
      turn.accepted = true;
      if (turn.status === 'submitting') {
        turn.status = 'running';
      }
      turnByNativeKey.set(turnKey(session.threadId, turn.nativeTurnId), turn);

      // Drain any notifications that arrived BEFORE turn/start response.
      const buffered = earlyBuffers.get(session.threadId);
      earlyBuffers.delete(session.threadId);
      if (buffered && (!turn.finalized || turn.awaitingNativeTerminal)) {
        for (const item of buffered.items) {
          if (turn.finalized && !turn.awaitingNativeTerminal) {
            break;
          }
          const notifTurnId = extractNotificationTurnId(item.method, item.params);
          if (notifTurnId === turn.nativeTurnId) {
            processTurnNotification(session, turn, item.method, item.params);
          }
        }
      }

      // If turn/start response itself reported a terminal status, reconcile.
      if ((!turn.finalized || turn.awaitingNativeTerminal) && validatedTurn.status !== 'inProgress') {
        processTurnNotification(session, turn, 'turn/completed', {
          threadId: session.threadId,
          turn: result.turn,
        });
      }

      // If caller requested cancel while turn/start was in flight, dispatch interrupt now.
      if (!turn.finalized && turn.cancelRequested && !closed) {
        void sendInterruptInternal(session, turn, effectiveLimits.interruptTimeoutMs);
      }

      return Object.freeze({
        duplicate: false,
        turn: buildTurnSummary(session, turn),
        completion: turn.completionDeferred.promise,
      });
    },

    async interruptTurn(input) {
      assertOnlyAllowedKeys(input, INTERRUPT_TURN_KEYS, 'interruptTurn');
      if (!isValidClientId(input.sessionId) || !isValidClientId(input.turnId)) {
        throw new BrainError('invalid_request', 'Invalid sessionId or turnId format.', 400, false);
      }
      const timeoutMs = input.timeoutMs !== undefined
        ? assertPositiveInt(input.timeoutMs, 'timeoutMs')
        : effectiveLimits.interruptTimeoutMs;
      const session = sessions.get(input.sessionId);
      if (!session) {
        throw new BrainError('session_not_found', 'Session was not found.', 404, false);
      }
      const turn = session.turns.get(input.turnId);
      if (!turn) {
        throw new BrainError('turn_not_found', 'Turn was not found in this session.', 404, false);
      }
      if (turn.finalized) {
        return sendInterruptInternal(session, turn, timeoutMs);
      }
      if (closed) {
        return Object.freeze({
          session_id: session.id,
          turn_id: turn.id,
          native_turn_id: turn.nativeTurnId,
          status: 'unknown',
          cancelled: false,
          outcome: turn.outcome ?? 'upstream_error',
          acked: turn.interruptAcked,
          cancellation_unknown: true,
        });
      }
      return sendInterruptInternal(session, turn, timeoutMs);
    },

    getSession(sessionId) {
      if (!isValidClientId(sessionId)) {
        throw new BrainError('invalid_request', 'Invalid sessionId format.', 400, false);
      }
      const session = sessions.get(sessionId);
      if (!session) {
        throw new BrainError('session_not_found', 'Session was not found.', 404, false);
      }
      return Object.freeze({
        session_id: session.id,
        thread_id: session.threadId,
        active_turn_id: session.activeTurnId,
        thread_uncertain: session.threadUncertain,
        uncertainty_reason: session.uncertainty?.reason ?? null,
        last_event_id: session.lastEventId,
        turns: session.turnOrder.map((id) => buildTurnSummary(session, session.turns.get(id))),
      });
    },

    getTurn(sessionId, turnId) {
      if (!isValidClientId(sessionId) || !isValidClientId(turnId)) {
        throw new BrainError('invalid_request', 'Invalid sessionId or turnId format.', 400, false);
      }
      const session = sessions.get(sessionId);
      if (!session) {
        throw new BrainError('session_not_found', 'Session was not found.', 404, false);
      }
      const turn = session.turns.get(turnId);
      if (!turn) {
        throw new BrainError('turn_not_found', 'Turn was not found in this session.', 404, false);
      }
      return buildTurnSummary(session, turn);
    },

    hasActiveOrUncertainOccupancy() {
      let activeSessions = 0;
      let uncertainSessions = 0;
      for (const session of sessions.values()) {
        if (session.activeTurnId !== null) {
          activeSessions += 1;
        }
        if (session.threadUncertain) {
          uncertainSessions += 1;
        }
      }
      const pendingStarts = pendingSessionStarts.size;
      return Object.freeze({
        occupied: activeSessions > 0 || uncertainSessions > 0 || pendingStarts > 0,
        active_sessions: activeSessions,
        uncertain_sessions: uncertainSessions,
        pending_starts: pendingStarts,
      });
    },

    releaseSession(sessionId) {
      if (!isValidClientId(sessionId)) {
        return Object.freeze({ released: false, reason: 'invalid_session_id' });
      }
      if (pendingSessionStarts.has(sessionId)) {
        return Object.freeze({ released: false, reason: 'pending' });
      }
      const session = sessions.get(sessionId);
      if (!session) {
        return Object.freeze({ released: false, reason: 'not_found' });
      }
      if (session.activeTurnId !== null) {
        return Object.freeze({ released: false, reason: 'active_turn' });
      }
      if (session.threadUncertain) {
        return Object.freeze({ released: false, reason: 'uncertain' });
      }
      deleteSessionRecords(sessionId, session);
      return Object.freeze({ released: true, reason: 'released' });
    },

    pruneIdleSessions(maxIdleMs) {
      assertPositiveInt(maxIdleMs, 'maxIdleMs', 365 * 24 * 60 * 60 * 1000);
      const now = clock();
      let releasedCount = 0;
      for (const [id, candidate] of Array.from(sessions.entries())) {
        if (
          candidate.activeTurnId === null &&
          !candidate.threadUncertain &&
          !pendingSessionStarts.has(id) &&
          now - candidate.lastAccessAt >= maxIdleMs
        ) {
          deleteSessionRecords(id, candidate);
          releasedCount += 1;
        }
      }
      return releasedCount;
    },

    dispose() {
      teardown('disposed', 'Codex bridge was disposed.');
    },
  });
}
