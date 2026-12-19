/**
 * Normalized, sanitized error model matching docs/protocol.md.
 *
 * Client-facing error payloads must never contain credentials, stack traces,
 * internal URLs/hostnames/IPs, account IDs, or local filesystem paths.
 */

export class BrainError extends Error {
  constructor(code, message, statusCode = 500, retryable = false, extras = null) {
    super(message);
    this.name = 'BrainError';
    this.code = code;
    this.statusCode = statusCode;
    this.retryable = Boolean(retryable);
    this.extras = extras && typeof extras === 'object' ? { ...extras } : null;
  }
}

export function createUnconfiguredProviderError() {
  return new BrainError(
    'auth_not_configured',
    'Model provider authorization is not configured on the server.',
    503,
    false,
  );
}

export function createCodexRuntimeUnverifiedError(
  message = 'Codex app-server runtime isolation is not verified; refusing to launch.',
  reason = 'runtime_policy_unverified',
) {
  const err = new BrainError(
    'codex_runtime_unverified',
    message,
    503,
    false,
  );
  err.reason = reason;
  return err;
}

export function toPublicError(error) {
  if (error instanceof BrainError) {
    return {
      code: error.code,
      message: error.message,
      retryable: error.retryable,
    };
  }
  return {
    code: 'internal_error',
    message: 'An unexpected server error occurred.',
    retryable: false,
  };
}

export function toErrorResponseBody(error) {
  const body = {
    error: toPublicError(error),
  };
  if (error instanceof BrainError && error.extras) {
    Object.assign(body, error.extras);
  }
  return body;
}
