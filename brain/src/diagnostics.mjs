import { BrainError } from './errors.mjs';

const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/g;
const MAX_MODEL_CHARS = 128;
const MAX_REASON_CHARS = 64;
const ALLOWED_OUTCOMES = new Set([
  'completed',
  'cancelled',
  'output_limit_exceeded',
  'empty_output',
  'timeout_headers',
  'timeout_first_visible',
  'timeout_idle',
  'timeout_total',
  'upstream_error',
  'auth_not_configured',
  'codex_runtime_unverified',
  'internal_error',
]);

export function sanitizeShortString(value, maxLength = MAX_REASON_CHARS) {
  if (typeof value !== 'string') {
    return null;
  }
  const cleaned = value.replace(CONTROL_CHAR_PATTERN, '').trim();
  if (cleaned.length === 0) {
    return null;
  }
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength) : cleaned;
}

export function sanitizeModelName(value) {
  return sanitizeShortString(value, MAX_MODEL_CHARS);
}

export function sanitizeOutcome(value) {
  if (typeof value === 'string' && ALLOWED_OUTCOMES.has(value)) {
    return value;
  }
  return 'internal_error';
}

function toNonNegativeInt(value, fallback = null) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return fallback;
  }
  const rounded = Math.round(value);
  return Number.isSafeInteger(rounded) && rounded >= 0 ? rounded : fallback;
}

function toBoolean(value, fallback = false) {
  return typeof value === 'boolean' ? value : fallback;
}

function toNullableBoolean(value) {
  return typeof value === 'boolean' ? value : null;
}

/**
 * Produces a strictly typed, bounded, sanitized telemetry snapshot.
 *
 * Never retains prompt text, assistant text, thinking text, private URLs,
 * headers, credentials, or stack traces.
 */
export function sanitizeTelemetry(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const requested = src.requested && typeof src.requested === 'object'
    ? src.requested
    : {};
  const reqOptions = requested.options && typeof requested.options === 'object'
    ? requested.options
    : null;
  const context = src.context && typeof src.context === 'object'
    ? src.context
    : {};
  const timings = src.timings_ms && typeof src.timings_ms === 'object'
    ? src.timings_ms
    : {};
  const counts = src.counts && typeof src.counts === 'object'
    ? src.counts
    : {};
  const durations = src.durations_ns && typeof src.durations_ns === 'object'
    ? src.durations_ns
    : {};
  const socket = src.socket && typeof src.socket === 'object'
    ? src.socket
    : {};

  return Object.freeze({
    requested: Object.freeze({
      model: sanitizeModelName(requested.model),
      think: toNullableBoolean(requested.think),
      options: reqOptions
        ? Object.freeze({
          num_predict: toNonNegativeInt(reqOptions.num_predict, null),
          num_ctx: toNonNegativeInt(reqOptions.num_ctx, null),
        })
        : null,
    }),
    returned_model: sanitizeModelName(src.returned_model),
    context: Object.freeze({
      message_count: toNonNegativeInt(context.message_count, 0),
      char_count: toNonNegativeInt(context.char_count, 0),
      truncated: toBoolean(context.truncated, false),
      dropped_messages: toNonNegativeInt(context.dropped_messages, 0),
    }),
    timings_ms: Object.freeze({
      headers: toNonNegativeInt(timings.headers, null),
      first_raw_chunk: toNonNegativeInt(timings.first_raw_chunk, null),
      first_visible: toNonNegativeInt(timings.first_visible, null),
      total: toNonNegativeInt(timings.total, null),
    }),
    counts: Object.freeze({
      raw_bytes: toNonNegativeInt(counts.raw_bytes, 0),
      thinking_chars: toNonNegativeInt(counts.thinking_chars, 0),
      visible_chars: toNonNegativeInt(counts.visible_chars, 0),
      prompt_eval_count: toNonNegativeInt(counts.prompt_eval_count, null),
      eval_count: toNonNegativeInt(counts.eval_count, null),
    }),
    durations_ns: Object.freeze({
      total: toNonNegativeInt(durations.total, null),
      load: toNonNegativeInt(durations.load, null),
      prompt_eval: toNonNegativeInt(durations.prompt_eval, null),
      eval: toNonNegativeInt(durations.eval, null),
    }),
    done_reason: sanitizeShortString(src.done_reason, MAX_REASON_CHARS),
    outcome: sanitizeOutcome(src.outcome),
    socket: Object.freeze({
      aborted: toBoolean(socket.aborted, false),
      destroyed: toBoolean(socket.destroyed, false),
    }),
  });
}

function getMessageText(message) {
  if (!message || typeof message !== 'object') {
    return null;
  }
  if (typeof message.text === 'string') {
    return message.text;
  }
  if (typeof message.content === 'string') {
    return message.content;
  }
  return null;
}

/**
 * Selects the trailing contiguous complete (user, assistant) history pairs
 * that fit within maxContextMessages and maxContextChars INCLUDING the current
 * user message.
 *
 * Throws history_limit_exceeded instead of silently sending over-cap input.
 */
export function selectRequestContext(
  historyMessages,
  currentText,
  { maxContextMessages, maxContextChars },
) {
  if (typeof currentText !== 'string') {
    throw new BrainError(
      'invalid_request',
      'Current message must be a string.',
      400,
      false,
    );
  }
  if (
    !Number.isSafeInteger(maxContextMessages) ||
    maxContextMessages < 1 ||
    !Number.isSafeInteger(maxContextChars) ||
    maxContextChars < 1
  ) {
    throw new BrainError(
      'invalid_config',
      'Context bounds must be positive integers.',
      500,
      false,
    );
  }
  if (currentText.length > maxContextChars) {
    throw new BrainError(
      'history_limit_exceeded',
      `Current message exceeds the ${maxContextChars}-character context limit.`,
      400,
      false,
    );
  }

  const history = Array.isArray(historyMessages) ? historyMessages : [];
  const selectedPairsReversed = [];
  let messageCount = 1; // Current user message.
  let charCount = currentText.length;
  let truncated = false;
  let end = history.length;

  // Defensively ignore any trailing unpaired message so only complete
  // (user, assistant) pairs precede the current user turn.
  if (end % 2 !== 0) {
    truncated = true;
    end -= 1;
  }

  let idx = end - 1;
  while (idx >= 1) {
    const assistantMsg = history[idx];
    const userMsg = history[idx - 1];
    const assistantText = getMessageText(assistantMsg);
    const userText = getMessageText(userMsg);

    if (
      !userMsg ||
      !assistantMsg ||
      userMsg.role !== 'user' ||
      assistantMsg.role !== 'assistant' ||
      userText === null ||
      assistantText === null
    ) {
      truncated = true;
      break;
    }

    const pairChars = userText.length + assistantText.length;
    if (
      messageCount + 2 <= maxContextMessages &&
      charCount + pairChars <= maxContextChars
    ) {
      selectedPairsReversed.push(
        Object.freeze({ role: 'assistant', content: assistantText }),
        Object.freeze({ role: 'user', content: userText }),
      );
      messageCount += 2;
      charCount += pairChars;
      idx -= 2;
    } else {
      truncated = true;
      break;
    }
  }

  if (idx >= 0) {
    truncated = true;
  }

  const selectedHistory = selectedPairsReversed.reverse();
  const droppedMessages = history.length - selectedHistory.length;
  const messages = Object.freeze([
    ...selectedHistory,
    Object.freeze({ role: 'user', content: currentText }),
  ]);

  return Object.freeze({
    messages,
    messageCount,
    charCount,
    truncated: truncated || droppedMessages > 0,
    droppedMessages,
  });
}

/**
 * Verifies an already-assembled upstream messages array respects context caps
 * so no caller can silently send an over-cap request.
 */
export function assertBoundedMessages(
  messages,
  { maxContextMessages, maxContextChars },
) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new BrainError(
      'invalid_request',
      'Chat request requires at least one message.',
      400,
      false,
    );
  }
  if (messages.length > maxContextMessages) {
    throw new BrainError(
      'history_limit_exceeded',
      `Chat context exceeds the ${maxContextMessages}-message limit.`,
      400,
      false,
    );
  }
  let totalChars = 0;
  for (const msg of messages) {
    if (
      !msg ||
      typeof msg !== 'object' ||
      typeof msg.role !== 'string' ||
      typeof msg.content !== 'string'
    ) {
      throw new BrainError(
        'invalid_request',
        'Chat message entries must include string role and content fields.',
        400,
        false,
      );
    }
    totalChars += msg.content.length;
    if (totalChars > maxContextChars) {
      throw new BrainError(
        'history_limit_exceeded',
        `Chat context exceeds the ${maxContextChars}-character limit.`,
        400,
        false,
      );
    }
  }
  return totalChars;
}
