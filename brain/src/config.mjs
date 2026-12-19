import {
  validateRemoteCwd,
  validateSshTarget,
} from './codex/ssh_transport.mjs';
import { BrainError } from './errors.mjs';

export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 8080;
export const MAX_CONCURRENT_TURNS_CEILING = 4;

export const DEFAULT_UPSTREAM_THINK = false;
export const DEFAULT_UPSTREAM_NUM_PREDICT = 128;
export const MIN_UPSTREAM_NUM_PREDICT = 1;
export const MAX_UPSTREAM_NUM_PREDICT = 512;
export const DEFAULT_UPSTREAM_NUM_CTX = 4096;
export const MIN_UPSTREAM_NUM_CTX = 512;
export const MAX_UPSTREAM_NUM_CTX = 8192;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;

export const DEFAULT_LIMITS = Object.freeze({
  maxRequestBodyBytes: 16 * 1024,
  maxInputLength: 2000,
  maxAssistantChars: 16000,
  maxContextMessages: 16,
  maxContextChars: 4000,
  maxHistoryMessages: 40,
  maxHistoryChars: 16000,
  maxSessions: 100,
  maxConcurrentTurns: 1,
  sessionTtlMs: 30 * 60 * 1000,
  maxRetainedTurnsPerSession: 40,
  maxReplayEventsPerTurn: 200,
  maxListenersPerTurn: 4,
  upstreamTimeoutMs: 60 * 1000,
  upstreamHeaderTimeoutMs: 25 * 1000,
  upstreamFirstContentTimeoutMs: 30 * 1000,
  upstreamIdleTimeoutMs: 15 * 1000,
  sttTimeoutMs: 20 * 1000,
  maxAudioBytes: 5 * 1024 * 1024,
  maxUpstreamLineBytes: 64 * 1024,
  serverHeadersTimeoutMs: 15 * 1000,
  serverRequestTimeoutMs: 30 * 1000,
  serverKeepAliveTimeoutMs: 5 * 1000,
  sseKeepaliveIntervalMs: 15 * 1000,
});

export function isLoopbackHost(hostname) {
  if (typeof hostname !== 'string') {
    return false;
  }
  return LOOPBACK_HOSTS.has(hostname.trim().toLowerCase());
}

/**
 * Validates and normalizes an explicit upstream model provider base URL.
 *
 * TLS (https://) is mandatory for remote hosts. Plain http:// is allowed only
 * for loopback hosts (localhost, 127.0.0.1, ::1).
 */
export function parseProviderBaseUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw new BrainError(
      'invalid_config',
      'Model provider base URL must be a non-empty string.',
      500,
      false,
    );
  }

  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new BrainError(
      'invalid_config',
      'Model provider base URL is not a valid URL.',
      500,
      false,
    );
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new BrainError(
      'invalid_config',
      'Model provider base URL must use https:// (or http:// for loopback only).',
      500,
      false,
    );
  }

  if (parsed.username || parsed.password) {
    throw new BrainError(
      'invalid_config',
      'Model provider base URL must not embed credentials.',
      500,
      false,
    );
  }

  if (parsed.search || parsed.hash) {
    throw new BrainError(
      'invalid_config',
      'Model provider base URL must not include query parameters or fragments.',
      500,
      false,
    );
  }

  if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
    throw new BrainError(
      'invalid_config',
      'TLS (https://) is mandatory for remote model providers; http:// is permitted only for loopback hosts.',
      500,
      false,
    );
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${cleanPath}`;
}

export function validateModelName(rawModel) {
  if (typeof rawModel !== 'string') {
    throw new BrainError(
      'invalid_config',
      'Model name must be a string.',
      500,
      false,
    );
  }
  const trimmed = rawModel.trim();
  if (trimmed.length === 0 || trimmed.length > 128) {
    throw new BrainError(
      'invalid_config',
      'Model name must be between 1 and 128 characters.',
      500,
      false,
    );
  }
  if (CONTROL_CHAR_PATTERN.test(trimmed)) {
    throw new BrainError(
      'invalid_config',
      'Model name must not contain control characters.',
      500,
      false,
    );
  }
  return trimmed;
}

export function validateThinkFlag(value, label = 'OLLAMA_THINK') {
  if (typeof value !== 'boolean') {
    throw new BrainError(
      'invalid_config',
      `${label} must be a boolean.`,
      500,
      false,
    );
  }
  return value;
}

export function validateBoundedInteger(value, min, max, label) {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new BrainError(
      'invalid_config',
      `${label} must be an integer between ${min} and ${max}.`,
      500,
      false,
    );
  }
  return value;
}

function parseStrictBoolean(rawValue, fallback, label) {
  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === '') {
    return fallback;
  }
  const text = String(rawValue).trim();
  if (text === 'true') {
    return true;
  }
  if (text === 'false') {
    return false;
  }
  throw new BrainError(
    'invalid_config',
    `${label} must be "true" or "false".`,
    500,
    false,
  );
}

function parseIntInRange(rawValue, fallback, min, max, label) {
  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === '') {
    return fallback;
  }
  const text = String(rawValue).trim();
  if (!/^(?:0|[1-9][0-9]*)$/.test(text)) {
    throw new BrainError(
      'invalid_config',
      `${label} must be an integer between ${min} and ${max}.`,
      500,
      false,
    );
  }
  const parsed = Number.parseInt(text, 10);
  return validateBoundedInteger(parsed, min, max, label);
}

/**
 * Loads server configuration from explicit environment variables.
 *
 * Defaults bind strictly to loopback 127.0.0.1:8080 and leave the model
 * provider unconfigured unless:
 * - BRAIN_PROVIDER=codex-ssh with BOTH CODEX_SSH_TARGET and CODEX_REMOTE_CWD, or
 * - BOTH OLLAMA_BASE_URL and OLLAMA_MODEL are set (with BRAIN_PROVIDER unset or "ollama").
 */
export function loadConfig(env = process.env) {
  const rawHost = env.BRAIN_HOST ?? env.HOST ?? DEFAULT_HOST;
  const host = String(rawHost).trim() || DEFAULT_HOST;
  const port = parseIntInRange(
    env.BRAIN_PORT ?? env.PORT,
    DEFAULT_PORT,
    1,
    65535,
    'PORT',
  );

  const rawProvider = typeof env.BRAIN_PROVIDER === 'string'
    ? env.BRAIN_PROVIDER.trim()
    : '';
  if (rawProvider !== '' && rawProvider !== 'ollama' && rawProvider !== 'codex-ssh') {
    throw new BrainError(
      'invalid_config',
      'BRAIN_PROVIDER must be "ollama" or "codex-ssh".',
      500,
      false,
    );
  }

  const rawBaseUrl = typeof env.OLLAMA_BASE_URL === 'string'
    ? env.OLLAMA_BASE_URL.trim()
    : '';
  const rawModel = typeof env.OLLAMA_MODEL === 'string'
    ? env.OLLAMA_MODEL.trim()
    : '';

  const maxConcurrentTurns = parseIntInRange(
    env.MAX_CONCURRENT_TURNS,
    DEFAULT_LIMITS.maxConcurrentTurns,
    1,
    MAX_CONCURRENT_TURNS_CEILING,
    'MAX_CONCURRENT_TURNS',
  );

  const ollamaThink = parseStrictBoolean(
    env.OLLAMA_THINK,
    DEFAULT_UPSTREAM_THINK,
    'OLLAMA_THINK',
  );
  const ollamaNumPredict = parseIntInRange(
    env.OLLAMA_NUM_PREDICT,
    DEFAULT_UPSTREAM_NUM_PREDICT,
    MIN_UPSTREAM_NUM_PREDICT,
    MAX_UPSTREAM_NUM_PREDICT,
    'OLLAMA_NUM_PREDICT',
  );
  const ollamaNumCtx = parseIntInRange(
    env.OLLAMA_NUM_CTX,
    DEFAULT_UPSTREAM_NUM_CTX,
    MIN_UPSTREAM_NUM_CTX,
    MAX_UPSTREAM_NUM_CTX,
    'OLLAMA_NUM_CTX',
  );

  const rawSttBaseUrl = typeof env.STT_BASE_URL === 'string'
    ? env.STT_BASE_URL.trim()
    : '';
  const sttBaseUrl = rawSttBaseUrl ? parseProviderBaseUrl(rawSttBaseUrl) : null;
  const sttApiKey = typeof env.STT_API_KEY === 'string'
    ? env.STT_API_KEY.trim()
    : '';
  const sttLanguage = typeof env.STT_LANGUAGE === 'string' && env.STT_LANGUAGE.trim()
    ? env.STT_LANGUAGE.trim()
    : 'zh,en';
  const sttConfigured = Boolean(sttBaseUrl);

  if (rawProvider === 'codex-ssh') {
    const rawSshTarget = typeof env.CODEX_SSH_TARGET === 'string'
      ? env.CODEX_SSH_TARGET
      : '';
    const rawRemoteCwd = typeof env.CODEX_REMOTE_CWD === 'string'
      ? env.CODEX_REMOTE_CWD
      : '';
    if (!rawSshTarget || !rawRemoteCwd) {
      throw new BrainError(
        'invalid_config',
        'BRAIN_PROVIDER=codex-ssh requires both CODEX_SSH_TARGET and CODEX_REMOTE_CWD.',
        500,
        false,
      );
    }
    const codexSshTarget = validateSshTarget(rawSshTarget);
    const codexRemoteCwd = validateRemoteCwd(rawRemoteCwd);

    return Object.freeze({
      host,
      port,
      providerType: 'codex-ssh',
      ollamaBaseUrl: null,
      ollamaModel: null,
      ollamaThink,
      ollamaNumPredict,
      ollamaNumCtx,
      codexSshTarget,
      codexRemoteCwd,
      sttBaseUrl,
      sttApiKey,
      sttLanguage,
      sttConfigured,
      providerConfigured: true,
      limits: Object.freeze({
        ...DEFAULT_LIMITS,
        maxConcurrentTurns,
      }),
    });
  }

  const ollamaBaseUrl = rawBaseUrl ? parseProviderBaseUrl(rawBaseUrl) : null;
  const ollamaModel = rawModel ? validateModelName(rawModel) : null;
  const providerConfigured = Boolean(ollamaBaseUrl && ollamaModel);
  const providerType = providerConfigured ? 'ollama' : 'unconfigured';

  return Object.freeze({
    host,
    port,
    providerType,
    ollamaBaseUrl,
    ollamaModel,
    ollamaThink,
    ollamaNumPredict,
    ollamaNumCtx,
    codexSshTarget: null,
    codexRemoteCwd: null,
    sttBaseUrl,
    sttApiKey,
    sttLanguage,
    sttConfigured,
    providerConfigured,
    limits: Object.freeze({
      ...DEFAULT_LIMITS,
      maxConcurrentTurns,
    }),
  });
}
