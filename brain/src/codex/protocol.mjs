import { sanitizeShortString } from '../diagnostics.mjs';
import { BrainError } from '../errors.mjs';
import { isPlainObject } from './framing.mjs';

const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const MAX_NATIVE_ID_CHARS = 256;
const MAX_CLIENT_META_CHARS = 64;

/**
 * Strict internal outbound method allowlist for the offline chat bridge.
 * No public arbitrary RPC method is exposed.
 */
export const ALLOWED_REQUEST_METHODS = Object.freeze([
  'initialize',
  'thread/start',
  'thread/resume',
  'turn/start',
  'turn/interrupt',
]);

const ALLOWED_REQUEST_METHOD_SET = new Set(ALLOWED_REQUEST_METHODS);

export const ALLOWED_NOTIFICATION_METHODS = Object.freeze([
  'initialized',
]);

const ALLOWED_NOTIFICATION_METHOD_SET = new Set(ALLOWED_NOTIFICATION_METHODS);

export const KNOWN_SERVER_REQUEST_METHODS = Object.freeze([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/tool/requestUserInput',
  'mcpServer/elicitation/request',
  'item/permissions/requestApproval',
  'item/tool/call',
  'account/chatgptAuthTokens/refresh',
  'attestation/generate',
  'applyPatchApproval',
  'execCommandApproval',
]);

const KNOWN_SERVER_REQUEST_METHOD_SET = new Set(KNOWN_SERVER_REQUEST_METHODS);

const APPROVAL_SERVER_REQUEST_METHOD_SET = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/tool/requestUserInput',
  'mcpServer/elicitation/request',
  'item/permissions/requestApproval',
  'applyPatchApproval',
  'execCommandApproval',
]);

export function isApprovalServerRequestMethod(method) {
  return typeof method === 'string' && APPROVAL_SERVER_REQUEST_METHOD_SET.has(method);
}

const THREAD_START_SETTING_KEYS = new Set([
  'cwd',
  'sandbox',
  'approvalPolicy',
  'approvalsReviewer',
]);

const UNSUPPORTED_TOOL_ITEM_TYPES = Object.freeze(new Set([
  'commandExecution',
  'fileChange',
  'mcpToolCall',
  'dynamicToolCall',
  'collabAgentToolCall',
  'subAgentActivity',
  'webSearch',
  'imageView',
  'imageGeneration',
  'functionCallOutput',
  'sleep',
]));

const UNSUPPORTED_TOOL_NOTIFICATION_METHODS = Object.freeze(new Set([
  'item/commandExecution/outputDelta',
  'item/commandExecution/terminalInteraction',
  'item/fileChange/outputDelta',
  'item/fileChange/patchUpdated',
  'item/mcpToolCall/progress',
  'command/exec/outputDelta',
  'process/outputDelta',
  'process/exited',
  'item/autoApprovalReview/started',
  'item/autoApprovalReview/completed',
  'autoApprovalReview/strictReviewRequired',
]));

const ALLOWED_TURN_STATUSES = Object.freeze(new Set([
  'completed',
  'interrupted',
  'failed',
  'inProgress',
]));

const ALLOWED_RATE_LIMIT_REACHED_TYPES = Object.freeze(new Set([
  'rate_limit_reached',
  'workspace_owner_credits_depleted',
  'workspace_member_credits_depleted',
  'workspace_owner_usage_limit_reached',
  'workspace_member_usage_limit_reached',
]));

const QUOTA_ERROR_INFO = Object.freeze({
  rateLimitExceeded: Object.freeze({
    code: 'rate_limited',
    retryable: true,
    reason: 'rate_limit_exceeded',
    message: 'Upstream rate limit reached. Please retry later.',
  }),
  usageLimitExceeded: Object.freeze({
    code: 'rate_limited',
    retryable: false,
    reason: 'usage_limit_exceeded',
    message: 'Upstream usage limit reached.',
  }),
  sessionBudgetExceeded: Object.freeze({
    code: 'rate_limited',
    retryable: false,
    reason: 'session_budget_exceeded',
    message: 'Upstream session budget reached.',
  }),
  apiKeySpendLimitExceeded: Object.freeze({
    code: 'rate_limited',
    retryable: false,
    reason: 'spend_limit_exceeded',
    message: 'Upstream spend limit reached.',
  }),
  projectSpendLimitExceeded: Object.freeze({
    code: 'rate_limited',
    retryable: false,
    reason: 'spend_limit_exceeded',
    message: 'Upstream spend limit reached.',
  }),
  organizationSpendLimitExceeded: Object.freeze({
    code: 'rate_limited',
    retryable: false,
    reason: 'spend_limit_exceeded',
    message: 'Upstream spend limit reached.',
  }),
  gatewaySpendLimitExceeded: Object.freeze({
    code: 'rate_limited',
    retryable: false,
    reason: 'spend_limit_exceeded',
    message: 'Upstream spend limit reached.',
  }),
});

export function assertAllowedRequestMethod(method) {
  if (typeof method !== 'string' || !ALLOWED_REQUEST_METHOD_SET.has(method)) {
    throw new BrainError(
      'invalid_request',
      'Disallowed Codex RPC method.',
      400,
      false,
    );
  }
}

export function assertAllowedNotificationMethod(method) {
  if (typeof method !== 'string' || !ALLOWED_NOTIFICATION_METHOD_SET.has(method)) {
    throw new BrainError(
      'invalid_request',
      'Disallowed Codex notification method.',
      400,
      false,
    );
  }
}

export function assertOnlyAllowedKeys(
  obj,
  allowedKeys,
  label = 'input',
  { errorCode = 'invalid_request', statusCode = 400 } = {},
) {
  if (!isPlainObject(obj)) {
    throw new BrainError(
      errorCode,
      `${label} must be a plain object.`,
      statusCode,
      false,
    );
  }
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) {
      throw new BrainError(
        errorCode,
        `${label} contains an unsupported field.`,
        statusCode,
        false,
      );
    }
  }
}

export function validateNativeId(value, label = 'id') {
  if (typeof value !== 'string') {
    throw new BrainError(
      'provider_unavailable',
      `Invalid ${label} received from upstream.`,
      502,
      false,
    );
  }
  if (value.length === 0 || value.length > MAX_NATIVE_ID_CHARS || CONTROL_CHAR_PATTERN.test(value)) {
    throw new BrainError(
      'provider_unavailable',
      `Invalid ${label} received from upstream.`,
      502,
      false,
    );
  }
  return value;
}

function validateClientMetaString(value, label) {
  if (typeof value !== 'string') {
    throw new BrainError('invalid_config', `${label} must be a string.`, 500, false);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_CLIENT_META_CHARS || CONTROL_CHAR_PATTERN.test(trimmed)) {
    throw new BrainError(
      'invalid_config',
      `${label} must be 1-${MAX_CLIENT_META_CHARS} printable characters.`,
      500,
      false,
    );
  }
  return trimmed;
}

const CLIENT_INFO_KEYS = new Set(['name', 'version', 'title']);

/**
 * Reconstructs InitializeParams strictly from validated fields.
 * Never spreads caller config/capabilities.
 */
export function buildInitializeParams(clientInfo) {
  assertOnlyAllowedKeys(clientInfo, CLIENT_INFO_KEYS, 'clientInfo', {
    errorCode: 'invalid_config',
    statusCode: 500,
  });
  const out = {
    name: validateClientMetaString(clientInfo.name, 'clientInfo.name'),
    version: validateClientMetaString(clientInfo.version, 'clientInfo.version'),
  };
  if (clientInfo.title !== undefined && clientInfo.title !== null) {
    out.title = validateClientMetaString(clientInfo.title, 'clientInfo.title');
  }
  return { clientInfo: out };
}

/**
 * Validates trusted server-side thread/start settings (never from phone input).
 * Allows strictly cwd (absolute POSIX path), sandbox "read-only",
 * approvalPolicy "on-request", and approvalsReviewer "user".
 */
export function validateThreadStartSettings(settings) {
  assertOnlyAllowedKeys(settings, THREAD_START_SETTING_KEYS, 'threadSettings', {
    errorCode: 'invalid_config',
    statusCode: 500,
  });
  if (
    typeof settings.cwd !== 'string' ||
    settings.cwd.length === 0 ||
    settings.cwd.length > 1024 ||
    !settings.cwd.startsWith('/') ||
    CONTROL_CHAR_PATTERN.test(settings.cwd)
  ) {
    throw new BrainError(
      'invalid_config',
      'threadSettings.cwd must be an absolute POSIX path without control characters.',
      500,
      false,
    );
  }
  if (settings.sandbox !== 'read-only') {
    throw new BrainError(
      'invalid_config',
      'threadSettings.sandbox must be "read-only".',
      500,
      false,
    );
  }
  if (settings.approvalPolicy !== 'on-request') {
    throw new BrainError(
      'invalid_config',
      'threadSettings.approvalPolicy must be "on-request".',
      500,
      false,
    );
  }
  if (settings.approvalsReviewer !== 'user') {
    throw new BrainError(
      'invalid_config',
      'threadSettings.approvalsReviewer must be "user".',
      500,
      false,
    );
  }
  return Object.freeze({
    cwd: settings.cwd,
    sandbox: 'read-only',
    approvalPolicy: 'on-request',
    approvalsReviewer: 'user',
  });
}

/**
 * Reconstructs ThreadStartParams.
 * Returns {} when omitted (preserving offline bridge default), or strictly
 * validated trusted operator thread settings when supplied at construction.
 */
export function buildThreadStartParams(threadSettings) {
  if (threadSettings === undefined) {
    return {};
  }
  const validated = validateThreadStartSettings(threadSettings);
  return {
    cwd: validated.cwd,
    sandbox: validated.sandbox,
    approvalPolicy: validated.approvalPolicy,
    approvalsReviewer: validated.approvalsReviewer,
  };
}

function validateOutboundId(value, label) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_NATIVE_ID_CHARS || CONTROL_CHAR_PATTERN.test(value)) {
    throw new BrainError('invalid_request', `Invalid ${label}.`, 400, false);
  }
  return value;
}

/**
 * Reconstructs ThreadResumeParams strictly with validated threadId.
 */
export function buildThreadResumeParams(threadId) {
  return { threadId: validateOutboundId(threadId, 'threadId') };
}

/**
 * Reconstructs TurnStartParams strictly with threadId and a single new text
 * input item (never full conversation history, never caller config/cwd/policy).
 * Uses only the verified minimal Mini stable 0.178.0 fields (input, threadId).
 */
export function buildTurnStartParams(threadId, text, maxInputLength) {
  const validThreadId = validateOutboundId(threadId, 'threadId');
  if (typeof text !== 'string') {
    throw new BrainError('invalid_request', 'text must be a non-empty string.', 400, false);
  }
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    throw new BrainError('invalid_request', 'text cannot be empty.', 400, false);
  }
  if (trimmed.length > maxInputLength) {
    throw new BrainError(
      'history_limit_exceeded',
      `text exceeds the ${maxInputLength}-character limit.`,
      400,
      false,
    );
  }
  return {
    threadId: validThreadId,
    input: [{ type: 'text', text: trimmed }],
  };
}

/**
 * Reconstructs TurnInterruptParams strictly with validated threadId and turnId.
 */
export function buildTurnInterruptParams(threadId, turnId) {
  return {
    threadId: validateOutboundId(threadId, 'threadId'),
    turnId: validateOutboundId(turnId, 'turnId'),
  };
}

/**
 * Validates InitializeResponse. Tolerates absent codexHome for forward
 * compatibility and never exposes codexHome path in returned metadata.
 */
export function validateInitializeResponse(result) {
  if (!isPlainObject(result)) {
    throw new BrainError(
      'provider_unavailable',
      'Invalid initialize response from upstream.',
      502,
      false,
    );
  }
  return Object.freeze({
    user_agent: sanitizeShortString(result.userAgent, 128),
    platform_family: sanitizeShortString(result.platformFamily, 32),
    platform_os: sanitizeShortString(result.platformOs, 32),
  });
}

/**
 * Validates ThreadStartResponse or ThreadResumeResponse.
 */
export function validateThreadResponse(result) {
  if (!isPlainObject(result) || !isPlainObject(result.thread)) {
    throw new BrainError(
      'provider_unavailable',
      'Invalid thread response from upstream.',
      502,
      false,
    );
  }
  return {
    threadId: validateNativeId(result.thread.id, 'thread.id'),
  };
}

/**
 * Validates a Turn object from TurnStartResponse / turn/started / turn/completed.
 */
export function validateTurnPayload(turn) {
  if (!isPlainObject(turn)) {
    throw new BrainError(
      'provider_unavailable',
      'Invalid turn payload from upstream.',
      502,
      false,
    );
  }
  const turnId = validateNativeId(turn.id, 'turn.id');
  const status = typeof turn.status === 'string' && ALLOWED_TURN_STATUSES.has(turn.status)
    ? turn.status
    : null;
  if (status === null) {
    throw new BrainError(
      'provider_unavailable',
      'Unsupported turn status received from upstream.',
      502,
      false,
    );
  }
  return {
    turnId,
    status,
    error: isPlainObject(turn.error) ? turn.error : null,
  };
}

/**
 * Normalizes a Codex TurnError into a sanitized brain error + outcome without
 * retaining raw private upstream messages, additionalDetails, or misalignment text.
 */
export function normalizeTurnError(turnError, { willRetry = false } = {}) {
  const info = isPlainObject(turnError) ? turnError.codexErrorInfo : null;

  if (typeof info === 'string') {
    const quota = Object.prototype.hasOwnProperty.call(QUOTA_ERROR_INFO, info)
      ? QUOTA_ERROR_INFO[info]
      : null;
    if (quota) {
      return Object.freeze({
        code: quota.code,
        message: quota.message,
        retryable: willRetry ? true : quota.retryable,
        outcome: 'upstream_error',
        reason: quota.reason,
        quota: true,
      });
    }
    if (info === 'contextWindowExceeded') {
      return Object.freeze({
        code: 'history_limit_exceeded',
        message: 'Upstream context window limit exceeded.',
        retryable: false,
        outcome: 'upstream_error',
        reason: 'context_window_exceeded',
        quota: false,
      });
    }
    if (info === 'unauthorized') {
      return Object.freeze({
        code: 'auth_not_configured',
        message: 'Upstream authorization failed.',
        retryable: false,
        outcome: 'auth_not_configured',
        reason: 'unauthorized',
        quota: false,
      });
    }
    if (
      info === 'serverOverloaded' ||
      info === 'flexUnavailable' ||
      info === 'policyCapacityUnavailable' ||
      info === 'internalServerError'
    ) {
      return Object.freeze({
        code: 'provider_unavailable',
        message: 'Upstream model provider is temporarily unavailable.',
        retryable: true,
        outcome: 'upstream_error',
        reason: 'provider_transient',
        quota: false,
      });
    }
    if (info === 'modelNotFound') {
      return Object.freeze({
        code: 'provider_unavailable',
        message: 'Configured upstream model is unavailable.',
        retryable: false,
        outcome: 'upstream_error',
        reason: 'model_not_found',
        quota: false,
      });
    }
    if (
      info === 'cyberPolicy' ||
      info === 'bioPolicy' ||
      info === 'misalignmentPolicyViolation' ||
      info === 'inferenceHookDenied'
    ) {
      return Object.freeze({
        code: 'provider_unavailable',
        message: 'Request was blocked by upstream policy.',
        retryable: false,
        outcome: 'upstream_error',
        reason: 'policy_blocked',
        quota: false,
      });
    }
    if (info === 'badRequest') {
      return Object.freeze({
        code: 'provider_unavailable',
        message: 'Upstream rejected the request.',
        retryable: false,
        outcome: 'upstream_error',
        reason: 'bad_request',
        quota: false,
      });
    }
    if (info === 'tooManyDenials') {
      return Object.freeze({
        code: 'provider_unavailable',
        message: 'Upstream turn stopped after repeated denials.',
        retryable: false,
        outcome: 'upstream_error',
        reason: 'too_many_denials',
        quota: false,
      });
    }
  } else if (isPlainObject(info)) {
    if (
      Object.prototype.hasOwnProperty.call(info, 'httpConnectionFailed') ||
      Object.prototype.hasOwnProperty.call(info, 'responseStreamConnectionFailed') ||
      Object.prototype.hasOwnProperty.call(info, 'responseStreamDisconnected') ||
      Object.prototype.hasOwnProperty.call(info, 'responseTooManyFailedAttempts')
    ) {
      return Object.freeze({
        code: 'provider_unavailable',
        message: 'Upstream connection failed.',
        retryable: true,
        outcome: 'upstream_error',
        reason: 'stream_transport_error',
        quota: false,
      });
    }
    if (Object.prototype.hasOwnProperty.call(info, 'activeTurnNotSteerable')) {
      return Object.freeze({
        code: 'turn_conflict',
        message: 'Active turn cannot accept input right now.',
        retryable: true,
        outcome: 'upstream_error',
        reason: 'active_turn_not_steerable',
        quota: false,
      });
    }
  }

  return Object.freeze({
    code: 'provider_unavailable',
    message: 'Upstream model provider reported an error.',
    retryable: Boolean(willRetry),
    outcome: 'upstream_error',
    reason: 'upstream_error',
    quota: false,
  });
}

function toFiniteIntOrNull(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return null;
  }
  const rounded = Math.trunc(value);
  return Number.isSafeInteger(rounded) ? rounded : null;
}

function normalizeRateLimitWindow(win) {
  if (!isPlainObject(win)) {
    return null;
  }
  const used = toFiniteIntOrNull(win.usedPercent);
  if (used === null) {
    return null;
  }
  return Object.freeze({
    used_percent: Math.max(0, Math.min(100, used)),
    window_duration_mins: toFiniteIntOrNull(win.windowDurationMins),
    resets_at: toFiniteIntOrNull(win.resetsAt),
  });
}

/**
 * Normalizes AccountRateLimitsUpdatedNotification without retaining private
 * account/plan/limit metadata strings or raw balances.
 */
export function normalizeRateLimitSnapshot(params) {
  if (!isPlainObject(params) || !isPlainObject(params.rateLimits)) {
    return null;
  }
  const rl = params.rateLimits;
  const reachedType = typeof rl.rateLimitReachedType === 'string' &&
      ALLOWED_RATE_LIMIT_REACHED_TYPES.has(rl.rateLimitReachedType)
    ? rl.rateLimitReachedType
    : null;
  const spendControlReached = typeof rl.spendControlReached === 'boolean'
    ? rl.spendControlReached
    : null;
  const credits = isPlainObject(rl.credits) &&
      typeof rl.credits.hasCredits === 'boolean' &&
      typeof rl.credits.unlimited === 'boolean'
    ? Object.freeze({
      has_credits: rl.credits.hasCredits,
      unlimited: rl.credits.unlimited,
    })
    : null;

  return Object.freeze({
    limit_reached: reachedType !== null || spendControlReached === true,
    limit_type: reachedType,
    spend_control_reached: spendControlReached,
    primary: normalizeRateLimitWindow(rl.primary),
    secondary: normalizeRateLimitWindow(rl.secondary),
    credits,
  });
}

/**
 * Classifies unsupported tool/action item notifications distinctly.
 * Never asserts that tools were prevented upstream.
 */
export function classifyUnsupportedToolEvent(method, params) {
  if (!isPlainObject(params)) {
    return null;
  }
  if (method === 'item/started' || method === 'item/completed') {
    const item = isPlainObject(params.item) ? params.item : null;
    if (!item || typeof item.type !== 'string' || !UNSUPPORTED_TOOL_ITEM_TYPES.has(item.type)) {
      return null;
    }
    return Object.freeze({
      source: method,
      item_type: item.type,
      item_id: sanitizeShortString(item.id, MAX_NATIVE_ID_CHARS),
      thread_id: sanitizeShortString(params.threadId, MAX_NATIVE_ID_CHARS),
      turn_id: sanitizeShortString(params.turnId, MAX_NATIVE_ID_CHARS),
      upstream_prevention_proven: false,
    });
  }
  if (UNSUPPORTED_TOOL_NOTIFICATION_METHODS.has(method)) {
    return Object.freeze({
      source: method,
      item_type: method,
      item_id: sanitizeShortString(params.itemId, MAX_NATIVE_ID_CHARS),
      thread_id: sanitizeShortString(params.threadId, MAX_NATIVE_ID_CHARS),
      turn_id: sanitizeShortString(params.turnId, MAX_NATIVE_ID_CHARS),
      upstream_prevention_proven: false,
    });
  }
  return null;
}

/**
 * Validates a server-initiated JSON-RPC request ID and builds a bounded denial
 * error response without fulfilling tools, approvals, or token refreshes.
 */
export function buildServerRequestDenial(frame) {
  const { id, method } = frame;
  const validId =
    (typeof id === 'number' && Number.isSafeInteger(id)) ||
    (typeof id === 'string' && id.length > 0 && id.length <= MAX_NATIVE_ID_CHARS && !CONTROL_CHAR_PATTERN.test(id));
  if (!validId) {
    return null;
  }
  const safeMethod = typeof method === 'string' && KNOWN_SERVER_REQUEST_METHOD_SET.has(method)
    ? method
    : 'unknown';
  return {
    safeMethod,
    response: {
      id,
      error: {
        code: -32001,
        message: 'Request denied: chat-only bridge does not fulfill server-initiated requests.',
      },
    },
  };
}

/**
 * Validates a JSON-RPC error response object into a sanitized BrainError.
 */
export function normalizeJsonRpcError(rpcError) {
  const code = isPlainObject(rpcError) && typeof rpcError.code === 'number' && Number.isSafeInteger(rpcError.code)
    ? rpcError.code
    : null;
  const err = new BrainError(
    'provider_unavailable',
    'Upstream JSON-RPC request failed.',
    502,
    false,
  );
  err.rpcCode = code;
  return err;
}
