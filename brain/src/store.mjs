import crypto from 'node:crypto';

import { DEFAULT_LIMITS } from './config.mjs';
import {
  sanitizeTelemetry,
  selectRequestContext,
} from './diagnostics.mjs';
import {
  BrainError,
  createUnconfiguredProviderError,
  toPublicError,
} from './errors.mjs';

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export function isValidIdentifier(value) {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

function createOpaqueId(prefix) {
  return `${prefix}_${crypto.randomBytes(18).toString('base64url')}`;
}

function freezeMessage(role, text, createdAt) {
  return Object.freeze({
    id: createOpaqueId('msg'),
    role,
    text,
    created_at: createdAt,
  });
}

function isTerminalEventType(type) {
  return (
    type === 'turn.completed' ||
    type === 'turn.cancelled' ||
    type === 'turn.error'
  );
}

function buildTurnSnapshotPath(sessionId, turnId) {
  return `/v1/sessions/${sessionId}/turns/${turnId}`;
}

function buildTurnEventsPath(sessionId, turnId) {
  return `/v1/sessions/${sessionId}/turns/${turnId}/events`;
}

/**
 * Bounded in-memory session and turn store with:
 * - Random opaque session IDs
 * - Idle TTL expiration and deterministic max-session eviction
 * - Immutable user/assistant messages committed only on successful completion
 * - Session-global monotonically increasing event_id
 * - Bounded per-turn replay buffer with replay_window_expired signaling
 * - turn_id idempotency and 409 conflict checks
 * - Cancellation isolation preventing late provider output from committing
 */
export class SessionStore {
  constructor({
    provider,
    limits = DEFAULT_LIMITS,
    clock = () => Date.now(),
    onLog = () => {},
  }) {
    if (!provider || typeof provider.streamChat !== 'function') {
      throw new TypeError('SessionStore requires a provider with streamChat().');
    }
    this.provider = provider;
    this.limits = { ...DEFAULT_LIMITS, ...limits };
    this.clock = clock;
    this.onLog = typeof onLog === 'function' ? onLog : () => {};
    this.sessions = new Map();
    this.activeTurnCount = 0;
    this.sweepTimer = setInterval(
      () => this.pruneExpiredSessions(),
      Math.min(this.limits.sessionTtlMs, 60 * 1000),
    );
    if (typeof this.sweepTimer.unref === 'function') {
      this.sweepTimer.unref();
    }
  }

  _isoNow() {
    return new Date(this.clock()).toISOString();
  }

  _publicLimits() {
    return {
      max_input_length: this.limits.maxInputLength,
      max_assistant_chars: this.limits.maxAssistantChars,
      max_context_messages: this.limits.maxContextMessages,
      max_context_chars: this.limits.maxContextChars,
      max_history_messages: this.limits.maxHistoryMessages,
      max_history_chars: this.limits.maxHistoryChars,
      max_concurrent_turns: this.limits.maxConcurrentTurns,
      upstream_timeout_ms: this.limits.upstreamTimeoutMs,
      upstream_header_timeout_ms: this.limits.upstreamHeaderTimeoutMs,
      upstream_first_content_timeout_ms: this.limits.upstreamFirstContentTimeoutMs,
      upstream_idle_timeout_ms: this.limits.upstreamIdleTimeoutMs,
      session_ttl_ms: this.limits.sessionTtlMs,
      max_replay_events_per_turn: this.limits.maxReplayEventsPerTurn,
    };
  }

  _logTerminalTurn(session, turn) {
    try {
      this.onLog(Object.freeze({
        event: 'turn.terminal',
        timestamp: turn.completedAt ?? this._isoNow(),
        session_id: session.id,
        turn_id: turn.id,
        status: turn.status,
        error_code: turn.error ? turn.error.code : null,
        telemetry: turn.telemetry,
      }));
    } catch {
      // Log sinks must never alter turn outcomes.
    }
  }

  _finalizeTelemetry(turn, outcome) {
    const base = turn.telemetry && typeof turn.telemetry === 'object'
      ? turn.telemetry
      : {};
    const elapsedTotal = Math.max(0, this.clock() - turn.startedAtMs);
    const baseTimings = base.timings_ms && typeof base.timings_ms === 'object'
      ? base.timings_ms
      : {};
    const baseCounts = base.counts && typeof base.counts === 'object'
      ? base.counts
      : {};
    const sanitized = sanitizeTelemetry({
      ...base,
      context: {
        message_count: turn.contextMessageCount,
        char_count: turn.contextCharCount,
        truncated: turn.contextTruncated,
        dropped_messages: turn.contextDroppedMessages,
      },
      timings_ms: {
        ...baseTimings,
        total: typeof baseTimings.total === 'number' ? baseTimings.total : elapsedTotal,
      },
      counts: {
        ...baseCounts,
        visible_chars: turn.assistantText.length,
      },
      outcome: outcome ?? base.outcome ?? 'internal_error',
    });
    turn.telemetry = sanitized;
    return sanitized;
  }

  _acquireTurnSlot(turn) {
    if (this.activeTurnCount >= this.limits.maxConcurrentTurns) {
      throw new BrainError(
        'rate_limited',
        'Server is busy processing another turn. Please retry later.',
        429,
        true,
      );
    }
    this.activeTurnCount += 1;
    turn.holdsSlot = true;
  }

  _releaseTurnSlot(turn) {
    if (turn.holdsSlot) {
      turn.holdsSlot = false;
      this.activeTurnCount = Math.max(0, this.activeTurnCount - 1);
    }
  }

  pruneExpiredSessions() {
    const now = this.clock();
    for (const [sessionId, session] of this.sessions.entries()) {
      if (now - session.lastAccessAt >= this.limits.sessionTtlMs) {
        this._destroySession(sessionId, session, 'session_expired');
      }
    }
  }

  _destroySession(sessionId, session, reason) {
    if (session.activeTurnId) {
      const activeTurn = session.turns.get(session.activeTurnId);
      if (activeTurn && activeTurn.status === 'running') {
        this._cancelTurnRecord(session, activeTurn, reason);
      }
    }
    this.sessions.delete(sessionId);
  }

  _evictIfFull() {
    while (this.sessions.size >= this.limits.maxSessions) {
      let oldestIdleId = null;
      let oldestIdleAt = Infinity;
      let oldestAnyId = null;
      let oldestAnyAt = Infinity;

      for (const [id, session] of this.sessions.entries()) {
        if (session.lastAccessAt < oldestAnyAt) {
          oldestAnyAt = session.lastAccessAt;
          oldestAnyId = id;
        }
        if (session.activeTurnId === null && session.lastAccessAt < oldestIdleAt) {
          oldestIdleAt = session.lastAccessAt;
          oldestIdleId = id;
        }
      }

      const victimId = oldestIdleId ?? oldestAnyId;
      if (!victimId) {
        throw new BrainError(
          'rate_limited',
          'Maximum session capacity reached. Please retry later.',
          503,
          true,
        );
      }
      const victim = this.sessions.get(victimId);
      this._destroySession(victimId, victim, 'session_evicted');
    }
  }

  createSession() {
    this.pruneExpiredSessions();
    this._evictIfFull();

    const now = this.clock();
    const sessionId = createOpaqueId('sess');
    const session = {
      id: sessionId,
      createdAt: new Date(now).toISOString(),
      lastAccessAt: now,
      lastEventId: 0,
      messages: [],
      historyTruncated: false,
      droppedMessageCount: 0,
      turns: new Map(),
      turnOrder: [],
      activeTurnId: null,
    };

    this.sessions.set(sessionId, session);
    return {
      session_id: session.id,
      created_at: session.createdAt,
      last_event_id: session.lastEventId,
      provider_configured: Boolean(this.provider.configured),
      limits: this._publicLimits(),
    };
  }

  _requireSession(sessionId) {
    this.pruneExpiredSessions();
    if (!isValidIdentifier(sessionId)) {
      throw new BrainError(
        'invalid_request',
        'Invalid session_id format.',
        400,
        false,
      );
    }
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new BrainError(
        'session_not_found',
        'Session was not found or has expired.',
        404,
        false,
      );
    }
    session.lastAccessAt = this.clock();
    return session;
  }

  _requireTurn(session, turnId) {
    if (!isValidIdentifier(turnId)) {
      throw new BrainError(
        'invalid_request',
        'Invalid turn_id format.',
        400,
        false,
      );
    }
    const turn = session.turns.get(turnId);
    if (!turn) {
      throw new BrainError(
        'turn_not_found',
        'Turn was not found in this session.',
        404,
        false,
      );
    }
    return turn;
  }

  _turnSummary(session, turn) {
    const firstAvailable = turn.events.length > 0
      ? turn.events[0].event_id
      : turn.lastEventId;
    const summary = {
      session_id: session.id,
      turn_id: turn.id,
      status: turn.status,
      user_text: turn.userText,
      assistant_text: turn.assistantText,
      committed: turn.committed,
      first_available_event_id: firstAvailable,
      last_event_id: turn.lastEventId,
      evicted_through_event_id: turn.evictedThroughEventId,
      replay_truncated: turn.replayTruncated,
      error: turn.error,
      history_truncated: session.historyTruncated,
      dropped_message_count: session.droppedMessageCount,
      context_truncated: turn.contextTruncated,
      context_dropped_messages: turn.contextDroppedMessages,
      context_message_count: turn.contextMessageCount,
      context_char_count: turn.contextCharCount,
      telemetry: turn.telemetry,
      created_at: turn.createdAt,
      completed_at: turn.completedAt,
      stream_url: buildTurnEventsPath(session.id, turn.id),
      snapshot_url: buildTurnSnapshotPath(session.id, turn.id),
    };
    if (turn.cancellationUnknown) {
      summary.cancellation_unknown = true;
    }
    return summary;
  }

  getSessionSnapshot(sessionId) {
    const session = this._requireSession(sessionId);
    return {
      session_id: session.id,
      created_at: session.createdAt,
      last_event_id: session.lastEventId,
      provider_configured: Boolean(this.provider.configured),
      history_truncated: session.historyTruncated,
      dropped_message_count: session.droppedMessageCount,
      messages: Object.freeze(session.messages.slice()),
      active_turn_id: session.activeTurnId,
      turns: session.turnOrder.map((id) =>
        this._turnSummary(session, session.turns.get(id)),
      ),
    };
  }

  getTurnSnapshot(sessionId, turnId) {
    const session = this._requireSession(sessionId);
    const turn = this._requireTurn(session, turnId);
    return this._turnSummary(session, turn);
  }

  _pruneTurns(session) {
    while (session.turnOrder.length >= this.limits.maxRetainedTurnsPerSession) {
      const oldestIdx = session.turnOrder.findIndex((id) => {
        const candidate = session.turns.get(id);
        return candidate && candidate.status !== 'running';
      });
      if (oldestIdx === -1) {
        break;
      }
      const [evictedId] = session.turnOrder.splice(oldestIdx, 1);
      session.turns.delete(evictedId);
    }
  }

  _emitEvent(session, turn, type, data) {
    const eventId = ++session.lastEventId;
    const event = Object.freeze({
      session_id: session.id,
      turn_id: turn.id,
      event_id: eventId,
      type,
      data: Object.freeze({ ...data }),
    });

    turn.events.push(event);
    turn.lastEventId = eventId;
    while (turn.events.length > this.limits.maxReplayEventsPerTurn) {
      const evicted = turn.events.shift();
      turn.evictedThroughEventId = evicted.event_id;
      turn.replayTruncated = true;
    }

    const terminal = isTerminalEventType(type);
    const listeners = Array.from(turn.listeners);
    if (terminal) {
      turn.listeners.clear();
    }
    for (const listener of listeners) {
      try {
        listener.send(event);
        if (terminal) {
          listener.close();
        }
      } catch {
        turn.listeners.delete(listener);
      }
    }
    return event;
  }

  _commitHistory(session, userText, assistantText, userCreatedAt, assistantCreatedAt) {
    const userMessage = freezeMessage('user', userText, userCreatedAt);
    const assistantMessage = freezeMessage(
      'assistant',
      assistantText,
      assistantCreatedAt,
    );
    session.messages.push(userMessage, assistantMessage);

    let totalChars = session.messages.reduce(
      (sum, msg) => sum + msg.text.length,
      0,
    );
    let droppedNow = 0;

    while (
      session.messages.length > this.limits.maxHistoryMessages ||
      (totalChars > this.limits.maxHistoryChars && session.messages.length > 2)
    ) {
      const removed = session.messages.shift();
      totalChars -= removed.text.length;
      droppedNow += 1;
    }

    if (droppedNow > 0) {
      session.historyTruncated = true;
      session.droppedMessageCount += droppedNow;
    }
  }

  submitTurn(sessionId, { turnId, text }) {
    const session = this._requireSession(sessionId);

    if (!isValidIdentifier(turnId)) {
      throw new BrainError(
        'invalid_request',
        'turn_id must be 1-64 ASCII alphanumeric, underscore, or hyphen characters.',
        400,
        false,
      );
    }

    if (typeof text !== 'string') {
      throw new BrainError(
        'invalid_request',
        'text must be a non-empty string.',
        400,
        false,
      );
    }

    const trimmed = text.trim();
    if (trimmed.length === 0) {
      throw new BrainError(
        'invalid_request',
        'text cannot be empty.',
        400,
        false,
      );
    }
    if (trimmed.length > this.limits.maxInputLength) {
      throw new BrainError(
        'history_limit_exceeded',
        `text exceeds the ${this.limits.maxInputLength}-character limit.`,
        400,
        false,
      );
    }

    const existing = session.turns.get(turnId);
    if (existing) {
      if (existing.userText !== trimmed) {
        throw new BrainError(
          'turn_conflict',
          'turn_id was already used with a different request body.',
          409,
          false,
        );
      }
      return {
        duplicate: true,
        turn: this._turnSummary(session, existing),
      };
    }

    if (session.activeTurnId !== null) {
      throw new BrainError(
        'turn_conflict',
        'Another turn is already active in this session.',
        409,
        true,
      );
    }

    if (this.activeTurnCount >= this.limits.maxConcurrentTurns) {
      throw new BrainError(
        'rate_limited',
        'Server is busy processing another turn. Please retry later.',
        429,
        true,
      );
    }

    const context = selectRequestContext(session.messages, trimmed, {
      maxContextMessages: this.limits.maxContextMessages,
      maxContextChars: this.limits.maxContextChars,
    });

    this._pruneTurns(session);

    const startedAtMs = this.clock();
    const createdAt = new Date(startedAtMs).toISOString();
    const turn = {
      id: turnId,
      status: 'running',
      userText: trimmed,
      assistantText: '',
      committed: false,
      error: null,
      startedAtMs,
      createdAt,
      completedAt: null,
      contextTruncated: context.truncated,
      contextDroppedMessages: context.droppedMessages,
      contextMessageCount: context.messageCount,
      contextCharCount: context.charCount,
      telemetry: null,
      events: [],
      lastEventId: session.lastEventId,
      evictedThroughEventId: 0,
      replayTruncated: false,
      holdsSlot: false,
      cancellationUnknown: false,
      cancelPromise: null,
      runPromise: null,
      abortController: new AbortController(),
      listeners: new Set(),
    };

    this._acquireTurnSlot(turn);
    session.turns.set(turnId, turn);
    session.turnOrder.push(turnId);
    session.activeTurnId = turnId;

    this._emitEvent(session, turn, 'turn.started', {});

    if (!this.provider.configured) {
      this._failTurnRecord(session, turn, createUnconfiguredProviderError());
      return {
        duplicate: false,
        turn: this._turnSummary(session, turn),
      };
    }

    turn.runPromise = this._runTurn(session, turn, context);

    return {
      duplicate: false,
      turn: this._turnSummary(session, turn),
    };
  }

  async _runTurn(session, turn, context) {
    try {
      await this.provider.streamChat({
        sessionId: session.id,
        turnId: turn.id,
        currentText: turn.userText,
        messages: context.messages,
        contextMeta: {
          messageCount: context.messageCount,
          charCount: context.charCount,
          truncated: context.truncated,
          droppedMessages: context.droppedMessages,
        },
        signal: turn.abortController.signal,
        onTelemetry: (telemetry) => {
          turn.telemetry = sanitizeTelemetry(telemetry);
        },
        onDelta: (chunk) => {
          if (
            turn.status !== 'running' ||
            turn.abortController.signal.aborted ||
            typeof chunk !== 'string' ||
            chunk.length === 0
          ) {
            return;
          }
          if (turn.assistantText.length + chunk.length > this.limits.maxAssistantChars) {
            const remaining = this.limits.maxAssistantChars - turn.assistantText.length;
            if (remaining > 0) {
              const partialChunk = chunk.slice(0, remaining);
              turn.assistantText += partialChunk;
              session.lastAccessAt = this.clock();
              this._emitEvent(session, turn, 'message.delta', { text: partialChunk });
            }
            const limitErr = new BrainError(
              'output_limit_exceeded',
              'Assistant response exceeded the configured server limit.',
              500,
              false,
            );
            turn.abortController.abort(limitErr);
            this._failTurnRecord(session, turn, limitErr);
            return;
          }
          turn.assistantText += chunk;
          session.lastAccessAt = this.clock();
          this._emitEvent(session, turn, 'message.delta', { text: chunk });
        },
      });

      if (turn.status !== 'running' || turn.abortController.signal.aborted) {
        return;
      }

      if (turn.assistantText.length === 0) {
        this._failTurnRecord(
          session,
          turn,
          new BrainError(
            'empty_output',
            'Upstream model finished without producing visible output.',
            502,
            false,
          ),
        );
        return;
      }

      const completedAt = this._isoNow();
      this._commitHistory(
        session,
        turn.userText,
        turn.assistantText,
        turn.createdAt,
        completedAt,
      );
      turn.status = 'completed';
      turn.completedAt = completedAt;
      turn.committed = true;
      session.activeTurnId = null;
      this._releaseTurnSlot(turn);
      session.lastAccessAt = this.clock();
      const telemetry = this._finalizeTelemetry(turn, 'completed');
      this._emitEvent(session, turn, 'turn.completed', {
        length: turn.assistantText.length,
        telemetry,
      });
      this._logTerminalTurn(session, turn);
    } catch (error) {
      if (turn.status !== 'running') {
        return;
      }
      if (error instanceof BrainError && error.code === 'turn_cancelled') {
        this._cancelTurnRecord(session, turn, error.reason ?? 'interrupted');
        return;
      }
      if (error?.cancellationUnknown === true) {
        turn.cancellationUnknown = true;
      }
      this._failTurnRecord(session, turn, error);
    }
  }

  _failTurnRecord(session, turn, error) {
    if (turn.status !== 'running') {
      return;
    }
    const publicError = toPublicError(error);
    turn.status = 'error';
    turn.error = publicError;
    turn.committed = false;
    turn.completedAt = this._isoNow();
    if (session.activeTurnId === turn.id) {
      session.activeTurnId = null;
    }
    this._releaseTurnSlot(turn);
    session.lastAccessAt = this.clock();

    let fallbackOutcome = 'internal_error';
    if (publicError.code === 'auth_not_configured') {
      fallbackOutcome = 'auth_not_configured';
    } else if (publicError.code === 'awaiting_approval') {
      fallbackOutcome = 'awaiting_approval';
    } else if (publicError.code === 'output_limit_exceeded') {
      fallbackOutcome = 'output_limit_exceeded';
    } else if (publicError.code === 'empty_output') {
      fallbackOutcome = 'empty_output';
    } else if (publicError.code === 'provider_unavailable') {
      fallbackOutcome = turn.telemetry?.outcome ?? 'upstream_error';
    }

    const telemetry = this._finalizeTelemetry(
      turn,
      turn.telemetry?.outcome && turn.telemetry.outcome !== 'internal_error'
        ? turn.telemetry.outcome
        : fallbackOutcome,
    );
    const eventData = {
      ...publicError,
      telemetry,
    };
    if (publicError.code === 'output_limit_exceeded') {
      eventData.partial_length = turn.assistantText.length;
    }
    if (turn.cancellationUnknown) {
      eventData.cancellation_unknown = true;
    }
    this._emitEvent(session, turn, 'turn.error', eventData);
    this._logTerminalTurn(session, turn);
  }

  _cancelTurnRecord(session, turn, reason = 'client_cancelled') {
    if (turn.status !== 'running') {
      return false;
    }
    turn.status = 'cancelled';
    turn.completedAt = this._isoNow();
    turn.committed = false;
    if (session.activeTurnId === turn.id) {
      session.activeTurnId = null;
    }
    this._releaseTurnSlot(turn);
    session.lastAccessAt = this.clock();
    turn.abortController.abort(
      new BrainError('turn_cancelled', 'Turn was cancelled.', 499, false),
    );
    const telemetry = this._finalizeTelemetry(turn, 'cancelled');
    this._emitEvent(session, turn, 'turn.cancelled', {
      reason,
      telemetry,
    });
    this._logTerminalTurn(session, turn);
    return true;
  }

  cancelTurn(sessionId, turnId, reason = 'client_cancelled') {
    const session = this._requireSession(sessionId);
    const turn = this._requireTurn(session, turnId);
    if (typeof this.provider.cancelTurn !== 'function') {
      const cancelled = this._cancelTurnRecord(session, turn, reason);
      return {
        cancelled,
        turn: this._turnSummary(session, turn),
      };
    }
    if (turn.status !== 'running') {
      return Promise.resolve({
        cancelled: false,
        ...(turn.cancellationUnknown ? { cancellation_unknown: true } : {}),
        turn: this._turnSummary(session, turn),
      });
    }
    if (turn.cancelPromise) {
      return turn.cancelPromise;
    }
    turn.cancelPromise = (async () => {
      try {
        const res = await this.provider.cancelTurn({
          sessionId: session.id,
          turnId: turn.id,
        });
        if (turn.status !== 'running') {
          return {
            cancelled: turn.status === 'cancelled',
            ...(turn.cancellationUnknown ? { cancellation_unknown: true } : {}),
            turn: this._turnSummary(session, turn),
          };
        }
        if (res && res.status === 'cancelled' && res.cancelled === true) {
          this._cancelTurnRecord(session, turn, reason);
          return {
            cancelled: true,
            turn: this._turnSummary(session, turn),
          };
        }
        if (res && (res.status === 'completed' || res.status === 'error')) {
          if (turn.runPromise) {
            await turn.runPromise;
          }
          return {
            cancelled: turn.status === 'cancelled',
            ...(turn.cancellationUnknown ? { cancellation_unknown: true } : {}),
            turn: this._turnSummary(session, turn),
          };
        }
        turn.cancellationUnknown = true;
        return {
          cancelled: false,
          cancellation_unknown: true,
          turn: {
            ...this._turnSummary(session, turn),
            cancellation_unknown: true,
          },
        };
      } finally {
        turn.cancelPromise = null;
      }
    })();
    return turn.cancelPromise;
  }

  /**
   * Validates cursor and attaches an SSE listener.
   *
   * Throws 400 invalid_request if cursor > session.lastEventId.
   * Throws 410 replay_window_expired if needed events were evicted.
   */
  subscribeToTurn(sessionId, turnId, cursor, listener) {
    const session = this._requireSession(sessionId);
    const turn = this._requireTurn(session, turnId);

    if (
      !Number.isSafeInteger(cursor) ||
      cursor < 0 ||
      cursor > session.lastEventId
    ) {
      throw new BrainError(
        'invalid_request',
        'Event cursor must be an integer between 0 and the latest session event_id.',
        400,
        false,
      );
    }

    if (turn.replayTruncated && cursor < turn.evictedThroughEventId) {
      throw new BrainError(
        'replay_window_expired',
        'Replay buffer expired for the requested event cursor. Recover via the snapshot endpoint.',
        410,
        false,
        { snapshot_url: buildTurnSnapshotPath(session.id, turn.id) },
      );
    }

    if (
      turn.status === 'running' &&
      turn.listeners.size >= this.limits.maxListenersPerTurn
    ) {
      throw new BrainError(
        'rate_limited',
        'Too many concurrent stream listeners for this turn.',
        429,
        true,
      );
    }

    const replayEvents = turn.events.filter((ev) => ev.event_id > cursor);
    const alreadyTerminal = turn.status !== 'running';

    if (!alreadyTerminal) {
      turn.listeners.add(listener);
    }

    return {
      replayEvents,
      alreadyTerminal,
      unsubscribe: () => {
        turn.listeners.delete(listener);
      },
    };
  }

  shutdown() {
    clearInterval(this.sweepTimer);
    for (const [sessionId, session] of this.sessions.entries()) {
      this._destroySession(sessionId, session, 'server_shutdown');
    }
  }
}
