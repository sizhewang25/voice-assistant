import { createCodexStdioBridge, DEFAULT_BRIDGE_LIMITS } from './codex/bridge.mjs';
import {
  createCodexSshTransport,
  validateRemoteCwd,
  validateSshTarget,
} from './codex/ssh_transport.mjs';
import { sanitizeShortString, sanitizeTelemetry } from './diagnostics.mjs';
import { BrainError } from './errors.mjs';

const DEFAULT_CLIENT_INFO = Object.freeze({
  name: 'voice-assistant-brain',
  version: '0.1.0',
});

function createDeferred() {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function turnMapKey(sessionId, turnId) {
  return `${sessionId}\0${turnId}`;
}

function emitTelemetrySafe(onTelemetry, telemetry) {
  if (typeof onTelemetry !== 'function') {
    return;
  }
  try {
    onTelemetry(telemetry);
  } catch {
    // Telemetry listeners must never alter turn outcomes.
  }
}

function emitLogSafe(onLog, entry) {
  if (typeof onLog !== 'function') {
    return;
  }
  try {
    onLog(Object.freeze(entry));
  } catch {
    // Log sinks must never alter provider outcomes.
  }
}

function buildStatusCode(errorCode) {
  if (errorCode === 'rate_limited') {
    return 429;
  }
  if (errorCode === 'history_limit_exceeded' || errorCode === 'invalid_request') {
    return 400;
  }
  if (errorCode === 'turn_conflict' || errorCode === 'awaiting_approval') {
    return 409;
  }
  if (errorCode === 'auth_not_configured') {
    return 503;
  }
  if (errorCode === 'turn_cancelled') {
    return 499;
  }
  return 502;
}

function resolveUserText(currentText, messages) {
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
    'text must be a non-empty string.',
    400,
    false,
  );
}

/**
 * Thin brain provider connecting phone -> brain HTTP/SSE -> official Codex
 * app-server stdio over an application-owned SSH child.
 *
 * - Reuses createCodexStdioBridge() directly with trusted constructor
 *   threadSettings (cwd, sandbox: "read-only", approvalPolicy: "on-request",
 *   approvalsReviewer: "user").
 * - Sends ONLY the new user text per turn onto the native persistent thread.
 * - Never auto-accepts server approval requests; emits bounded awaiting_approval
 *   operator signal and fails the turn with code "awaiting_approval".
 * - Never auto-restarts a dead transport or retries an accepted turn.
 */
export function createCodexSshProvider({
  target,
  remoteCwd,
  createTransport = createCodexSshTransport,
  clientInfo = DEFAULT_CLIENT_INFO,
  limits = {},
  onPid = () => {},
  onApproval = () => {},
  onLog = () => {},
  clock = () => Date.now(),
} = {}) {
  const validTarget = validateSshTarget(target);
  const validCwd = validateRemoteCwd(remoteCwd);
  if (typeof createTransport !== 'function') {
    throw new TypeError('createTransport must be a function.');
  }
  if (typeof onPid !== 'function') {
    throw new TypeError('onPid must be a function.');
  }
  if (typeof onApproval !== 'function') {
    throw new TypeError('onApproval must be a function.');
  }

  const threadSettings = Object.freeze({
    cwd: validCwd,
    sandbox: 'read-only',
    approvalPolicy: 'on-request',
    approvalsReviewer: 'user',
  });

  const bridgeLimits = Object.freeze({
    ...DEFAULT_BRIDGE_LIMITS,
    ...limits,
  });

  let transport = null;
  let bridge = null;
  let initPromise = null;
  let closePromise = null;
  let closed = false;
  let lastPidInfo = Object.freeze({
    localPid: null,
    remoteLauncherPid: null,
    remoteExitProven: false,
  });

  const activeTurns = new Map(); // `${sessionId}\0${turnId}` -> entry

  const handlePid = (info) => {
    lastPidInfo = Object.freeze({
      localPid: info?.localPid ?? null,
      remoteLauncherPid: info?.remoteLauncherPid ?? null,
      remoteExitProven: false,
    });
    try {
      onPid(lastPidInfo);
    } catch {
      // PID observers must never alter provider lifecycle.
    }
    emitLogSafe(onLog, {
      event: 'codex_ssh.pid',
      local_pid: lastPidInfo.localPid,
      remote_launcher_pid: lastPidInfo.remoteLauncherPid,
      remote_exit_proven: false,
    });
  };

  const triggerApprovalOnEntry = (entry, safeMethod) => {
    if (entry.finished || entry.awaitingApproval) {
      return;
    }
    entry.awaitingApproval = true;
    entry.approvalMethod = safeMethod;
    const signalPayload = Object.freeze({
      event: 'awaiting_approval',
      session_id: entry.sessionId,
      turn_id: entry.turnId,
      method: safeMethod,
      upstream_accepted: false,
    });
    try {
      onApproval(signalPayload);
    } catch {
      // Approval observers must never alter provider lifecycle.
    }
    emitLogSafe(onLog, signalPayload);
    entry.approvalDeferred.resolve({ method: safeMethod });
  };

  const handleBridgeEvent = (event) => {
    if (!event || typeof event !== 'object') {
      return;
    }

    if (event.type === 'codex.awaiting_approval') {
      const safeMethod = sanitizeShortString(event.data?.method, 64) ?? 'unknown';
      let matchedAny = false;
      if (event.session_id && event.turn_id) {
        const entry = activeTurns.get(turnMapKey(event.session_id, event.turn_id));
        if (entry) {
          matchedAny = true;
          triggerApprovalOnEntry(entry, safeMethod);
        }
      } else if (event.session_id) {
        for (const entry of activeTurns.values()) {
          if (entry.sessionId === event.session_id) {
            matchedAny = true;
            triggerApprovalOnEntry(entry, safeMethod);
          }
        }
      } else {
        for (const entry of activeTurns.values()) {
          matchedAny = true;
          triggerApprovalOnEntry(entry, safeMethod);
        }
      }
      if (!matchedAny) {
        const signalPayload = Object.freeze({
          event: 'awaiting_approval',
          session_id: event.session_id ?? null,
          turn_id: event.turn_id ?? null,
          method: safeMethod,
          upstream_accepted: false,
        });
        try {
          onApproval(signalPayload);
        } catch {
          // Approval observers must never alter provider lifecycle.
        }
        emitLogSafe(onLog, signalPayload);
      }
      return;
    }

    if (!event.session_id || !event.turn_id) {
      return;
    }
    const entry = activeTurns.get(turnMapKey(event.session_id, event.turn_id));
    if (!entry || entry.finished) {
      return;
    }

    if (event.type === 'message.delta') {
      if (entry.awaitingApproval || entry.cancelRequested) {
        return;
      }
      const text = event.data?.text;
      if (typeof text === 'string' && text.length > 0) {
        entry.onDelta(text);
      }
      return;
    }

    if (
      event.type === 'turn.completed' ||
      event.type === 'turn.cancelled' ||
      event.type === 'turn.error'
    ) {
      if (event.data?.telemetry) {
        entry.lastTelemetry = event.data.telemetry;
      }
    }
  };

  const ensureBridge = async () => {
    if (closed) {
      throw new BrainError(
        'provider_unavailable',
        'Codex SSH transport is closed and will not auto-restart.',
        502,
        false,
      );
    }
    if (bridge && !bridge.closed && bridge.state === 'ready') {
      return bridge;
    }
    if (bridge && bridge.closed) {
      closed = true;
      throw new BrainError(
        'provider_unavailable',
        'Codex SSH transport is closed and will not auto-restart.',
        502,
        false,
      );
    }
    if (initPromise) {
      return initPromise;
    }

    initPromise = (async () => {
      try {
        transport = createTransport({
          target: validTarget,
          remoteCwd: validCwd,
          onPid: handlePid,
        });
        if (transport && typeof transport.getPids === 'function') {
          const pids = transport.getPids();
          if (pids && (pids.localPid !== null || pids.remoteLauncherPid !== null)) {
            lastPidInfo = Object.freeze({
              localPid: pids.localPid ?? lastPidInfo.localPid,
              remoteLauncherPid: pids.remoteLauncherPid ?? lastPidInfo.remoteLauncherPid,
              remoteExitProven: false,
            });
          }
        }
        bridge = createCodexStdioBridge({
          transport,
          clientInfo,
          threadSettings,
          limits: bridgeLimits,
          onEvent: handleBridgeEvent,
          clock,
        });
        await bridge.initialize();
        return bridge;
      } catch (err) {
        closed = true;
        if (bridge) {
          bridge.dispose();
        }
        if (transport && typeof transport.close === 'function') {
          try {
            await transport.close();
          } catch {
            // Preserve original initialization failure.
          }
        }
        if (err instanceof BrainError) {
          throw err;
        }
        throw new BrainError(
          'provider_unavailable',
          'Failed to initialize Codex SSH transport.',
          502,
          false,
        );
      }
    })();

    return initPromise;
  };

  const safeInterrupt = async (sessionId, turnId) => {
    if (!bridge || bridge.closed) {
      return {
        status: 'unknown',
        cancelled: false,
        cancellation_unknown: true,
      };
    }
    try {
      return await bridge.interruptTurn({ sessionId, turnId });
    } catch {
      return {
        status: 'unknown',
        cancelled: false,
        cancellation_unknown: true,
      };
    }
  };

  const buildTelemetry = (entry, outcome, contextMeta, currentTextLength) => {
    const base = entry.lastTelemetry && typeof entry.lastTelemetry === 'object'
      ? entry.lastTelemetry
      : {};
    const baseTimings = base.timings_ms && typeof base.timings_ms === 'object'
      ? base.timings_ms
      : {};
    return sanitizeTelemetry({
      ...base,
      context: contextMeta
        ? {
          message_count: contextMeta.messageCount ?? 1,
          char_count: contextMeta.charCount ?? currentTextLength,
          truncated: contextMeta.truncated ?? false,
          dropped_messages: contextMeta.droppedMessages ?? 0,
        }
        : {
          message_count: 1,
          char_count: currentTextLength,
          truncated: false,
          dropped_messages: 0,
        },
      timings_ms: {
        ...baseTimings,
        total: typeof baseTimings.total === 'number'
          ? baseTimings.total
          : Math.max(0, clock() - entry.startedAtMs),
      },
      outcome,
    });
  };

  const failForApproval = async (entry, contextMeta, textLength, onTelemetry, hasNativeTurn) => {
    let interruptResult = null;
    if (hasNativeTurn) {
      interruptResult = await safeInterrupt(entry.sessionId, entry.turnId);
    }
    const telemetry = buildTelemetry(entry, 'awaiting_approval', contextMeta, textLength);
    emitTelemetrySafe(onTelemetry, telemetry);
    const err = new BrainError(
      'awaiting_approval',
      'Codex requested approval; automatic approval is disabled.',
      409,
      false,
    );
    if (interruptResult && (interruptResult.status === 'unknown' || interruptResult.cancellation_unknown)) {
      err.cancellationUnknown = true;
    }
    throw err;
  };

  return Object.freeze({
    name: 'codex-ssh',
    configured: true,

    getPids() {
      if (transport && typeof transport.getPids === 'function') {
        return transport.getPids();
      }
      return lastPidInfo;
    },

    async streamChat({
      sessionId,
      turnId,
      currentText,
      messages,
      contextMeta,
      signal,
      onDelta,
      onTelemetry,
    } = {}) {
      if (typeof sessionId !== 'string' || typeof turnId !== 'string') {
        throw new BrainError(
          'invalid_request',
          'codex-ssh provider requires sessionId and turnId.',
          400,
          false,
        );
      }
      if (typeof onDelta !== 'function') {
        throw new BrainError(
          'internal_error',
          'Missing stream delta callback.',
          500,
          false,
        );
      }
      const text = resolveUserText(currentText, messages);
      const key = turnMapKey(sessionId, turnId);
      const entry = {
        sessionId,
        turnId,
        stage: 'initializing',
        cancelRequested: false,
        awaitingApproval: false,
        approvalMethod: null,
        approvalDeferred: createDeferred(),
        finished: false,
        startedAtMs: clock(),
        lastTelemetry: null,
        onDelta,
      };
      activeTurns.set(key, entry);

      const onAbort = () => {
        entry.cancelRequested = true;
        if (entry.stage === 'submitted') {
          void safeInterrupt(sessionId, turnId);
        }
      };

      if (signal) {
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener('abort', onAbort, { once: true });
        }
      }

      try {
        if (entry.cancelRequested) {
          const telemetry = buildTelemetry(entry, 'cancelled', contextMeta, text.length);
          emitTelemetrySafe(onTelemetry, telemetry);
          throw new BrainError('turn_cancelled', 'Turn was cancelled.', 499, false);
        }

        const activeBridge = await ensureBridge();

        if (entry.cancelRequested) {
          const telemetry = buildTelemetry(entry, 'cancelled', contextMeta, text.length);
          emitTelemetrySafe(onTelemetry, telemetry);
          throw new BrainError('turn_cancelled', 'Turn was cancelled.', 499, false);
        }

        await activeBridge.startSession({ sessionId });

        if (entry.cancelRequested) {
          const telemetry = buildTelemetry(entry, 'cancelled', contextMeta, text.length);
          emitTelemetrySafe(onTelemetry, telemetry);
          throw new BrainError('turn_cancelled', 'Turn was cancelled.', 499, false);
        }

        entry.stage = 'submitted';
        const submitted = await activeBridge.submitTurn({
          sessionId,
          turnId,
          text,
        });

        if (submitted.duplicate) {
          if (submitted.turn.status === 'uncertain') {
            const telemetry = buildTelemetry(entry, 'upstream_error', contextMeta, text.length);
            emitTelemetrySafe(onTelemetry, telemetry);
            const err = new BrainError(
              'turn_conflict',
              'Turn outcome is uncertain and will not be retried.',
              409,
              false,
            );
            err.cancellationUnknown = true;
            err.uncertain = true;
            throw err;
          }
        }

        if (entry.awaitingApproval) {
          await failForApproval(
            entry,
            contextMeta,
            text.length,
            onTelemetry,
            Boolean(submitted.turn?.native_turn_id),
          );
        }

        // Guard against unhandled rejection when approval wins the race.
        submitted.completion.catch(() => {});

        const raceWinner = await Promise.race([
          submitted.completion.then((result) => ({ kind: 'completed', result })),
          entry.approvalDeferred.promise.then(() => ({ kind: 'approval' })),
        ]);

        if (raceWinner.kind === 'approval' || entry.awaitingApproval) {
          await failForApproval(
            entry,
            contextMeta,
            text.length,
            onTelemetry,
            Boolean(submitted.turn?.native_turn_id),
          );
        }

        const finalRes = raceWinner.result;
        if (finalRes.status === 'completed') {
          const telemetry = buildTelemetry(entry, 'completed', contextMeta, text.length);
          emitTelemetrySafe(onTelemetry, telemetry);
          return telemetry;
        }

        if (finalRes.status === 'cancelled') {
          const telemetry = buildTelemetry(entry, 'cancelled', contextMeta, text.length);
          emitTelemetrySafe(onTelemetry, telemetry);
          const cancelErr = new BrainError('turn_cancelled', 'Turn was cancelled.', 499, false);
          cancelErr.reason = 'interrupted';
          throw cancelErr;
        }

        const errorCode = finalRes.error?.code ?? 'provider_unavailable';
        const errorMessage = finalRes.error?.message ?? 'Upstream turn failed.';
        const retryable = Boolean(finalRes.error?.retryable);
        const outcome = finalRes.outcome ?? 'upstream_error';
        const telemetry = buildTelemetry(entry, outcome, contextMeta, text.length);
        emitTelemetrySafe(onTelemetry, telemetry);

        const err = new BrainError(
          errorCode,
          errorMessage,
          buildStatusCode(errorCode),
          retryable,
        );
        if (finalRes.cancellation_unknown || finalRes.uncertain || finalRes.status === 'uncertain') {
          err.cancellationUnknown = true;
          err.uncertain = true;
        }
        throw err;
      } finally {
        entry.finished = true;
        activeTurns.delete(key);
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
      }
    },

    async cancelTurn({ sessionId, turnId } = {}) {
      if (typeof sessionId !== 'string' || typeof turnId !== 'string') {
        return Object.freeze({
          status: 'unknown',
          cancelled: false,
          cancellation_unknown: true,
        });
      }
      const entry = activeTurns.get(turnMapKey(sessionId, turnId));
      if (entry && entry.stage === 'initializing') {
        entry.cancelRequested = true;
        return Object.freeze({
          session_id: sessionId,
          turn_id: turnId,
          status: 'cancelled',
          cancelled: true,
          already_terminal: false,
          cancellation_unknown: false,
        });
      }
      if (!bridge) {
        return Object.freeze({
          session_id: sessionId,
          turn_id: turnId,
          status: 'unknown',
          cancelled: false,
          cancellation_unknown: true,
        });
      }
      return safeInterrupt(sessionId, turnId);
    },

    close() {
      if (closePromise) {
        return closePromise;
      }
      closed = true;
      closePromise = (async () => {
        if (bridge) {
          bridge.dispose();
        }
        if (transport && typeof transport.close === 'function') {
          return transport.close();
        }
        return Object.freeze({
          localPid: lastPidInfo.localPid,
          remoteLauncherPid: lastPidInfo.remoteLauncherPid,
          exited: true,
          exitCode: null,
          exitSignal: null,
          signalSent: false,
          timedOut: false,
          remoteExitProven: false,
        });
      })();
      return closePromise;
    },
  });
}
