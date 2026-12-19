import { DEFAULT_LIMITS } from '../config.mjs';
import { sanitizeTelemetry } from '../diagnostics.mjs';
import {
  BrainError,
  createCodexRuntimeUnverifiedError,
} from '../errors.mjs';
import {
  DEFAULT_BRIDGE_LIMITS,
  createCodexStdioBridge,
} from './bridge.mjs';
import {
  createCodexSupervisor,
  createDefaultRuntimePolicyVerifier,
  isDefaultPolicyVerifier,
  validateCodexBinaryPath,
  validateCodexBinarySha256,
} from './supervisor.mjs';

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_WAIT_MS = 10 * 60 * 1000;

function monotonicMs() {
  return Number(process.hrtime.bigint()) / 1_000_000;
}

function emitTelemetrySafe(onTelemetry, telemetry) {
  if (typeof onTelemetry !== 'function') {
    return;
  }
  try {
    onTelemetry(telemetry);
  } catch {
    // Telemetry listeners must never mask or alter turn outcomes.
  }
}

function emitBridgeEventSafe(onBridgeEvent, event) {
  if (typeof onBridgeEvent !== 'function') {
    return;
  }
  try {
    onBridgeEvent(event);
  } catch {
    // Diagnostic observers must never alter protocol or turn state.
  }
}

function statusCodeForErrorCode(code) {
  switch (code) {
    case 'rate_limited':
      return 429;
    case 'auth_not_configured':
    case 'codex_runtime_unverified':
      return 503;
    case 'history_limit_exceeded':
    case 'invalid_request':
      return 400;
    case 'turn_conflict':
      return 409;
    case 'turn_cancelled':
      return 499;
    case 'output_limit_exceeded':
    case 'empty_output':
    case 'provider_unavailable':
    default:
      return 502;
  }
}

function classifyOutcomeFromError(err, fallback = 'upstream_error') {
  if (err instanceof BrainError) {
    if (err.code === 'codex_runtime_unverified') {
      return 'codex_runtime_unverified';
    }
    if (err.code === 'auth_not_configured') {
      return 'auth_not_configured';
    }
    if (err.code === 'turn_cancelled') {
      return 'cancelled';
    }
    if (err.code === 'output_limit_exceeded') {
      return 'output_limit_exceeded';
    }
    if (err.code === 'empty_output') {
      return 'empty_output';
    }
  }
  return err?.outcome ?? fallback;
}

function extractCurrentTurnText({ currentText, messages }) {
  if (typeof currentText === 'string') {
    return currentText;
  }
  if (Array.isArray(messages) && messages.length > 0) {
    const last = messages[messages.length - 1];
    if (last && typeof last === 'object' && last.role === 'user' && typeof last.content === 'string') {
      return last.content;
    }
  }
  throw new BrainError(
    'invalid_request',
    'Codex provider requires currentText for the new turn input.',
    400,
    false,
  );
}

function handlerKey(sessionId, turnId) {
  return `${sessionId}\0${turnId}`;
}

function validateSessionAndTurnIds(sessionId, turnId) {
  if (typeof sessionId !== 'string' || !ID_PATTERN.test(sessionId)) {
    throw new BrainError(
      'invalid_request',
      'Codex provider requires a valid sessionId.',
      400,
      false,
    );
  }
  if (typeof turnId !== 'string' || !ID_PATTERN.test(turnId)) {
    throw new BrainError(
      'invalid_request',
      'Codex provider requires a valid turnId.',
      400,
      false,
    );
  }
}

/**
 * Codex stdio app-server provider wired through the owned supervisor and
 * offline JSON-RPC bridge.
 *
 * Security invariants:
 * - Defaults to the built-in unverified policy verifier, failing visibly closed
 *   with codex_runtime_unverified before spawning app-server or creating temp dirs.
 * - Never enables real inference from environment variables alone.
 * - Uses a persistent native thread per brain session and sends ONLY the new
 *   turn text (never duplicate full history).
 * - Enforces global native concurrency = 1 across all sessions and blocks
 *   subsequent work whenever native occupancy is active or uncertain (even after
 *   brain-local cancel transitions to terminal cancelled).
 * - Never restarts or replays after crash, timeout, or uncertain accepted turn.
 */
export function createCodexProvider({
  binaryPath = null,
  binarySha256 = null,
  policyVerifier = createDefaultRuntimePolicyVerifier(),
  clientInfo = { name: 'voice-assistant-brain', version: '0.1.0' },
  limits = {},
  supervisorLimits = {},
  clock = () => Date.now(),
  onBridgeEvent = null,
  spawnImpl = undefined,
} = {}) {
  if (binaryPath !== null && binaryPath !== undefined && binaryPath !== '') {
    validateCodexBinaryPath(binaryPath);
  }
  if (binarySha256 !== null && binarySha256 !== undefined && binarySha256 !== '') {
    validateCodexBinarySha256(binarySha256);
  }
  if (!policyVerifier || typeof policyVerifier.verify !== 'function') {
    throw new BrainError(
      'invalid_config',
      'Codex policyVerifier must provide a verify() function.',
      500,
      false,
    );
  }

  const defaultUnverified = isDefaultPolicyVerifier(policyVerifier);
  const missingBinary = typeof binaryPath !== 'string' || binaryPath.trim().length === 0;
  const runtimeConfigured = !defaultUnverified && !missingBinary;

  const sessionTtlMs = typeof limits.sessionTtlMs === 'number' && Number.isSafeInteger(limits.sessionTtlMs) && limits.sessionTtlMs > 0
    ? limits.sessionTtlMs
    : DEFAULT_LIMITS.sessionTtlMs;

  const closeTimeoutMs = typeof limits.providerCloseTimeoutMs === 'number' &&
      Number.isSafeInteger(limits.providerCloseTimeoutMs) &&
      limits.providerCloseTimeoutMs > 0 &&
      limits.providerCloseTimeoutMs <= MAX_WAIT_MS
    ? limits.providerCloseTimeoutMs
    : DEFAULT_LIMITS.providerCloseTimeoutMs;

  const bridgeLimits = {
    maxLineBytes: limits.maxUpstreamLineBytes ?? limits.maxLineBytes ?? DEFAULT_BRIDGE_LIMITS.maxLineBytes,
    maxSessions: limits.maxSessions ?? DEFAULT_LIMITS.maxSessions,
    maxRetainedTurnsPerSession: limits.maxRetainedTurnsPerSession ?? DEFAULT_LIMITS.maxRetainedTurnsPerSession,
    maxInputLength: limits.maxInputLength ?? DEFAULT_LIMITS.maxInputLength,
    maxAssistantChars: limits.maxAssistantChars ?? DEFAULT_LIMITS.maxAssistantChars,
    requestTimeoutMs: limits.requestTimeoutMs ?? limits.upstreamHeaderTimeoutMs ?? DEFAULT_BRIDGE_LIMITS.requestTimeoutMs,
    turnTimeoutMs: limits.turnTimeoutMs ?? limits.upstreamTimeoutMs ?? DEFAULT_BRIDGE_LIMITS.turnTimeoutMs,
    turnIdleTimeoutMs: limits.turnIdleTimeoutMs ?? limits.upstreamIdleTimeoutMs ?? DEFAULT_BRIDGE_LIMITS.turnIdleTimeoutMs,
    interruptTimeoutMs: limits.interruptTimeoutMs ?? DEFAULT_BRIDGE_LIMITS.interruptTimeoutMs,
  };

  let supervisor = null;
  let bridge = null;
  let initPromise = null;
  let closePromise = null;
  let closed = false;
  let closing = false;
  let inFlightTurn = false;

  const activeHandlers = new Map();
  const pendingInterrupts = new Set();

  const buildUnavailableError = () => {
    if (defaultUnverified) {
      const verdict = policyVerifier.verify();
      return createCodexRuntimeUnverifiedError(
        verdict?.message,
        verdict?.reason ?? 'runtime_policy_unverified',
      );
    }
    return createCodexRuntimeUnverifiedError(
      'Codex binary path is not configured.',
      'binary_path_missing',
    );
  };

  const handleBridgeEvent = (event) => {
    if (event.session_id && event.turn_id) {
      const key = handlerKey(event.session_id, event.turn_id);
      const handler = activeHandlers.get(key);
      if (handler) {
        if (event.type === 'message.delta') {
          handler.onDeltaEvent(event.data.text);
        } else if (
          event.type === 'turn.completed' ||
          event.type === 'turn.cancelled' ||
          event.type === 'turn.error'
        ) {
          handler.onTerminalTelemetry(event.data.telemetry);
        }
      }
    }
    if (event.type !== 'message.delta') {
      emitBridgeEventSafe(onBridgeEvent, event);
    }
  };

  const initiateShutdown = (triggerReason = 'explicit_close') => {
    if (!closePromise) {
      closePromise = closeInternal(triggerReason);
    }
    return closePromise;
  };

  const handleBridgeClosed = (closedBridge, info) => {
    if (bridge !== closedBridge) {
      return;
    }
    const reason = typeof info?.reason === 'string' ? info.reason : 'transport_closed';
    if (!closing && !closed) {
      emitBridgeEventSafe(onBridgeEvent, {
        session_id: null,
        turn_id: null,
        event_id: null,
        type: 'codex.transport_closed',
        data: Object.freeze({
          reason,
          closing_supervisor: true,
        }),
      });
    }
    const shutdown = initiateShutdown(reason);
    // Prevent unhandled rejection when triggered asynchronously with no caller awaiting close().
    // The rejection remains stored on closePromise for explicit close(), and a sanitized
    // codex.supervisor_cleanup_error event is emitted immediately by closeInternal().
    shutdown.catch(() => {});
  };

  const ensureReady = async () => {
    if (!runtimeConfigured) {
      throw buildUnavailableError();
    }
    if (closed || closing) {
      throw new BrainError(
        'provider_unavailable',
        'Codex provider is closed and will not auto-restart.',
        502,
        false,
      );
    }
    if (bridge) {
      if (bridge.closed) {
        throw new BrainError(
          'provider_unavailable',
          'Codex transport is closed and will not auto-restart.',
          502,
          false,
        );
      }
      return bridge;
    }
    if (initPromise) {
      return initPromise;
    }

    initPromise = (async () => {
      const supOptions = {
        binaryPath,
        binarySha256,
        policyVerifier,
        limits: supervisorLimits,
      };
      if (spawnImpl !== undefined) {
        supOptions.spawnImpl = spawnImpl;
      }
      const createdSupervisor = createCodexSupervisor(supOptions);
      supervisor = createdSupervisor;

      let started;
      try {
        started = await createdSupervisor.start();
      } catch (err) {
        closed = true;
        throw err;
      }

      if (closing || closed) {
        try {
          await initiateShutdown('closed_during_startup');
        } catch {
          // Cleanup error is surfaced via closePromise and codex.supervisor_cleanup_error.
        }
        throw new BrainError(
          'provider_unavailable',
          'Codex provider closed during startup.',
          502,
          false,
        );
      }

      const createdBridge = createCodexStdioBridge({
        transport: started.child,
        clientInfo,
        limits: bridgeLimits,
        onEvent: handleBridgeEvent,
        clock,
      });
      bridge = createdBridge;

      // Subscribe immediately before initialize() so any fatal bridge closure
      // (including idle after initialize, with no active streamChat) triggers
      // one idempotent bounded own-supervisor shutdown.
      void createdBridge.whenClosed.then((info) => {
        handleBridgeClosed(createdBridge, info);
      });

      let initTimer = null;
      try {
        const initTimeoutMs = createdSupervisor.limits.startupTimeoutMs;
        await Promise.race([
          createdBridge.initialize(),
          new Promise((_, reject) => {
            initTimer = setTimeout(() => {
              const err = new BrainError(
                'provider_unavailable',
                'Codex app-server initialize handshake timed out.',
                504,
                false,
              );
              err.reason = 'startup_timeout';
              reject(err);
            }, initTimeoutMs);
            if (typeof initTimer.unref === 'function') {
              initTimer.unref();
            }
          }),
        ]);
      } catch (err) {
        createdBridge.dispose();
        closed = true;
        try {
          await initiateShutdown('initialize_failed');
        } catch (cleanupErr) {
          if (err && typeof err === 'object') {
            err.cleanupError = cleanupErr;
          }
        }
        throw err;
      } finally {
        if (initTimer !== null) {
          clearTimeout(initTimer);
        }
      }

      if (closing || closed || createdBridge.closed) {
        try {
          await initiateShutdown('closed_during_initialize');
        } catch {
          // Cleanup error is surfaced via closePromise and codex.supervisor_cleanup_error.
        }
        throw new BrainError(
          'provider_unavailable',
          'Codex transport closed during initialization.',
          502,
          false,
        );
      }

      return createdBridge;
    })();

    return initPromise;
  };

  const trackInterrupt = (promise) => {
    const tracked = Promise.resolve(promise).catch(() => {});
    pendingInterrupts.add(tracked);
    tracked.finally(() => {
      pendingInterrupts.delete(tracked);
    });
    return tracked;
  };

  const closeInternal = async (closeTriggerReason = 'explicit_close') => {
    closing = true;
    closed = true;

    let timer = null;
    let timedOut = false;
    let firstError = null;
    let supervisorResult = null;
    const boundedWork = (async () => {
      if (bridge) {
        try {
          bridge.dispose();
        } catch (err) {
          firstError ??= err;
        }
      }
      if (pendingInterrupts.size > 0) {
        await Promise.allSettled(Array.from(pendingInterrupts));
      }
      if (supervisor) {
        try {
          supervisorResult = await supervisor.close();
        } catch (err) {
          firstError ??= err;
        }
      }
    })();
    // Prevent unhandled rejection if boundedWork rejects after closeTimeoutMs expires.
    boundedWork.catch(() => {});

    const raceOutcome = await Promise.race([
      boundedWork.then(() => 'done'),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve('timeout'), closeTimeoutMs);
        if (typeof timer.unref === 'function') {
          timer.unref();
        }
      }),
    ]);

    if (timer !== null) {
      clearTimeout(timer);
    }
    if (raceOutcome === 'timeout') {
      timedOut = true;
      const timeoutErr = new BrainError(
        'provider_unavailable',
        'Codex supervisor shutdown timed out.',
        504,
        false,
      );
      timeoutErr.reason = 'close_timeout';
      firstError ??= timeoutErr;
    } else if (
      supervisor &&
      !firstError &&
      supervisorResult &&
      (supervisorResult.exited === false || supervisorResult.cwd_removed === false)
    ) {
      const incompleteErr = new BrainError(
        'provider_unavailable',
        'Codex supervisor shutdown did not complete cleanly.',
        502,
        false,
      );
      incompleteErr.reason = supervisorResult.exited === false
        ? 'child_not_exited'
        : 'cwd_cleanup_failed';
      firstError = incompleteErr;
    }

    activeHandlers.clear();

    const result = Object.freeze({
      closed: true,
      trigger: closeTriggerReason,
      exited: supervisorResult ? Boolean(supervisorResult.exited) : !supervisor,
      cwd_removed: supervisorResult ? Boolean(supervisorResult.cwd_removed) : !supervisor,
      signal_used: supervisorResult?.signal_used ?? null,
      timed_out: timedOut,
      error_code: firstError instanceof BrainError
        ? firstError.code
        : (firstError ? 'provider_unavailable' : null),
      error_reason: firstError?.reason ?? null,
    });

    if (firstError) {
      emitBridgeEventSafe(onBridgeEvent, {
        session_id: null,
        turn_id: null,
        event_id: null,
        type: 'codex.supervisor_cleanup_error',
        data: Object.freeze({
          trigger: closeTriggerReason,
          code: result.error_code,
          message: firstError instanceof BrainError
            ? firstError.message
            : 'Codex supervisor cleanup failed.',
          reason: result.error_reason,
          exited: result.exited,
          cwd_removed: result.cwd_removed,
          timed_out: timedOut,
        }),
      });
      throw firstError;
    }

    emitBridgeEventSafe(onBridgeEvent, {
      session_id: null,
      turn_id: null,
      event_id: null,
      type: 'codex.supervisor_cleanup',
      data: result,
    });
    return result;
  };

  return Object.freeze({
    name: 'codex',
    configured: runtimeConfigured,

    getUnavailableError: buildUnavailableError,

    getOccupancy() {
      if (!bridge) {
        return Object.freeze({
          occupied: inFlightTurn,
          active_sessions: inFlightTurn ? 1 : 0,
          uncertain_sessions: 0,
          pending_starts: 0,
        });
      }
      const bOcc = bridge.hasActiveOrUncertainOccupancy();
      return Object.freeze({
        occupied: inFlightTurn || bOcc.occupied,
        active_sessions: bOcc.active_sessions,
        uncertain_sessions: bOcc.uncertain_sessions,
        pending_starts: bOcc.pending_starts,
      });
    },

    releaseSession(sessionId) {
      if (!bridge) {
        return Object.freeze({ released: false, reason: 'uninitialized' });
      }
      return bridge.releaseSession(sessionId);
    },

    async close() {
      return initiateShutdown('explicit_close');
    },

    async streamChat({
      messages,
      sessionId,
      turnId,
      currentText,
      signal,
      onDelta,
      onTelemetry,
      contextMeta,
    } = {}) {
      const startedAt = monotonicMs();
      const elapsedMs = () => Math.max(0, Math.round(monotonicMs() - startedAt));

      let capturedTelemetry = null;
      let visibleChars = 0;

      const buildFinalTelemetry = (outcome, textLen = 0) => {
        if (capturedTelemetry) {
          return sanitizeTelemetry({
            ...capturedTelemetry,
            context: contextMeta
              ? {
                message_count: contextMeta.messageCount ?? 1,
                char_count: contextMeta.charCount ?? textLen,
                truncated: contextMeta.truncated ?? false,
                dropped_messages: contextMeta.droppedMessages ?? 0,
              }
              : capturedTelemetry.context,
            timings_ms: {
              ...capturedTelemetry.timings_ms,
              total: capturedTelemetry.timings_ms?.total ?? elapsedMs(),
            },
            counts: {
              ...capturedTelemetry.counts,
              visible_chars: Math.max(visibleChars, capturedTelemetry.counts?.visible_chars ?? 0),
            },
            outcome,
            socket: {
              aborted: Boolean(signal?.aborted || capturedTelemetry.socket?.aborted),
              destroyed: Boolean(bridge?.closed || closed || capturedTelemetry.socket?.destroyed),
            },
          });
        }
        return sanitizeTelemetry({
          context: contextMeta
            ? {
              message_count: contextMeta.messageCount ?? 1,
              char_count: contextMeta.charCount ?? textLen,
              truncated: contextMeta.truncated ?? false,
              dropped_messages: contextMeta.droppedMessages ?? 0,
            }
            : {
              message_count: 1,
              char_count: textLen,
              truncated: false,
              dropped_messages: 0,
            },
          timings_ms: {
            total: elapsedMs(),
          },
          counts: {
            visible_chars: visibleChars,
          },
          outcome,
          socket: {
            aborted: Boolean(signal?.aborted),
            destroyed: Boolean(bridge?.closed || closed),
          },
        });
      };

      if (!runtimeConfigured) {
        const err = buildUnavailableError();
        emitTelemetrySafe(onTelemetry, buildFinalTelemetry('codex_runtime_unverified', 0));
        throw err;
      }

      if (typeof onDelta !== 'function') {
        throw new BrainError(
          'internal_error',
          'Missing stream delta callback.',
          500,
          false,
        );
      }

      const text = extractCurrentTurnText({ currentText, messages });
      validateSessionAndTurnIds(sessionId, turnId);

      if (closing || closed) {
        const err = new BrainError(
          'provider_unavailable',
          'Codex provider is closed and will not auto-restart.',
          502,
          false,
        );
        emitTelemetrySafe(onTelemetry, buildFinalTelemetry('upstream_error', text.length));
        throw err;
      }

      if (bridge && bridge.closed) {
        const err = new BrainError(
          'provider_unavailable',
          'Codex transport is closed and will not auto-restart.',
          502,
          false,
        );
        emitTelemetrySafe(onTelemetry, buildFinalTelemetry('upstream_error', text.length));
        throw err;
      }

      // Global concurrency = 1 across all sessions, with uncertainty safety.
      if (inFlightTurn) {
        const err = new BrainError(
          'turn_conflict',
          'Native Codex runtime is busy with another turn.',
          409,
          true,
        );
        emitTelemetrySafe(onTelemetry, buildFinalTelemetry('upstream_error', text.length));
        throw err;
      }

      if (bridge) {
        bridge.pruneIdleSessions(sessionTtlMs);
        const occupancy = bridge.hasActiveOrUncertainOccupancy();
        if (occupancy.uncertain_sessions > 0) {
          const err = new BrainError(
            'turn_conflict',
            'Previous native Codex turn outcome is uncertain; refusing subsequent turn.',
            409,
            false,
          );
          emitTelemetrySafe(onTelemetry, buildFinalTelemetry('upstream_error', text.length));
          throw err;
        }
        if (occupancy.active_sessions > 0 || occupancy.pending_starts > 0) {
          const err = new BrainError(
            'turn_conflict',
            'Previous native Codex turn has not confirmed termination yet.',
            409,
            true,
          );
          emitTelemetrySafe(onTelemetry, buildFinalTelemetry('upstream_error', text.length));
          throw err;
        }
      }

      if (signal?.aborted) {
        const err = new BrainError('turn_cancelled', 'Turn was cancelled.', 499, false);
        emitTelemetrySafe(onTelemetry, buildFinalTelemetry('cancelled', text.length));
        throw err;
      }

      inFlightTurn = true;
      let submitAttempted = false;
      let aborted = false;
      let activeBridge = null;
      const key = handlerKey(sessionId, turnId);

      const onAbort = () => {
        aborted = true;
        if (submitAttempted && activeBridge && !activeBridge.closed) {
          trackInterrupt(activeBridge.interruptTurn({ sessionId, turnId }));
        }
      };

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      activeHandlers.set(key, {
        onDeltaEvent(deltaText) {
          if (aborted || signal?.aborted || typeof deltaText !== 'string' || deltaText.length === 0) {
            return;
          }
          visibleChars += deltaText.length;
          onDelta(deltaText);
        },
        onTerminalTelemetry(telemetry) {
          if (telemetry && typeof telemetry === 'object') {
            capturedTelemetry = telemetry;
          }
        },
      });

      try {
        activeBridge = await ensureReady();

        if (aborted || signal?.aborted) {
          throw new BrainError('turn_cancelled', 'Turn was cancelled.', 499, false);
        }

        // Re-check after async startup in case closing happened concurrently.
        if (closing || closed || activeBridge.closed) {
          throw new BrainError(
            'provider_unavailable',
            'Codex transport is closed and will not auto-restart.',
            502,
            false,
          );
        }

        await activeBridge.startSession({ sessionId });

        if (aborted || signal?.aborted) {
          throw new BrainError('turn_cancelled', 'Turn was cancelled.', 499, false);
        }

        submitAttempted = true;
        const submitted = await activeBridge.submitTurn({
          sessionId,
          turnId,
          text,
        });

        if (aborted || signal?.aborted) {
          trackInterrupt(activeBridge.interruptTurn({ sessionId, turnId }));
        }

        const result = await submitted.completion;

        if (result.status === 'completed') {
          const telemetry = buildFinalTelemetry('completed', text.length);
          emitTelemetrySafe(onTelemetry, telemetry);
          return telemetry;
        }

        if (result.status === 'cancelled') {
          const err = new BrainError('turn_cancelled', 'Turn was cancelled.', 499, false);
          err.outcome = 'cancelled';
          emitTelemetrySafe(onTelemetry, buildFinalTelemetry('cancelled', text.length));
          throw err;
        }

        const errCode = result.error?.code ?? 'provider_unavailable';
        const errMessage = result.error?.message ?? 'Upstream Codex turn failed.';
        const errRetryable = result.uncertain ? false : Boolean(result.error?.retryable);
        const mappedErr = new BrainError(
          errCode,
          errMessage,
          statusCodeForErrorCode(errCode),
          errRetryable,
        );
        mappedErr.outcome = result.outcome ?? classifyOutcomeFromError(mappedErr, 'upstream_error');
        mappedErr.uncertain = Boolean(result.uncertain);
        mappedErr.cancellation_unknown = Boolean(result.cancellation_unknown);

        emitTelemetrySafe(
          onTelemetry,
          buildFinalTelemetry(mappedErr.outcome, text.length),
        );
        throw mappedErr;
      } catch (err) {
        if (err instanceof BrainError && !capturedTelemetry) {
          emitTelemetrySafe(
            onTelemetry,
            buildFinalTelemetry(classifyOutcomeFromError(err), text.length),
          );
        }
        throw err;
      } finally {
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
        activeHandlers.delete(key);
        inFlightTurn = false;
      }
    },
  });
}
