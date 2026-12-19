import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';

import { DEFAULT_LIMITS, parseProviderBaseUrl } from './config.mjs';
import { BrainError } from './errors.mjs';

export const ALLOWED_AUDIO_CONTENT_TYPES = Object.freeze(new Set([
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/webm',
  'audio/ogg',
  'audio/mpeg',
  'audio/mp4',
  'audio/m4a',
  'audio/aac',
  'audio/flac',
  'application/octet-stream',
]));

const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_TRANSCRIPT_CHARS = 4000;
const LANGUAGE_PATTERN = /^[a-zA-Z]{2,3}(?:,[a-zA-Z]{2,3}){0,3}$/;

const CONTENT_TYPE_EXTENSIONS = Object.freeze({
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/webm': 'webm',
  'audio/ogg': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/flac': 'flac',
  'application/octet-stream': 'audio',
});

function monotonicMs() {
  return Number(process.hrtime.bigint()) / 1_000_000;
}

/**
 * Normalizes a request Content-Type header (stripping parameters like codecs).
 */
export function normalizeAudioContentType(rawHeader) {
  if (typeof rawHeader !== 'string') {
    return '';
  }
  return rawHeader.split(';', 1)[0].trim().toLowerCase();
}

export function validateAudioContentType(rawHeader) {
  const normalized = normalizeAudioContentType(rawHeader);
  if (!ALLOWED_AUDIO_CONTENT_TYPES.has(normalized)) {
    throw new BrainError(
      'unsupported_media_type',
      'Unsupported audio Content-Type.',
      415,
      false,
    );
  }
  return normalized;
}

export function validateSttLanguage(rawLanguage) {
  if (rawLanguage === undefined || rawLanguage === null || rawLanguage === '') {
    return undefined;
  }
  if (typeof rawLanguage !== 'string') {
    throw new BrainError('invalid_request', 'language must be a string.', 400, false);
  }
  const trimmed = rawLanguage.trim();
  if (!LANGUAGE_PATTERN.test(trimmed)) {
    throw new BrainError(
      'invalid_request',
      'language must be comma-separated ISO codes (e.g. zh,en).',
      400,
      false,
    );
  }
  return trimmed;
}

/**
 * Fail-closed STT provider returned when STT_BASE_URL is not configured.
 */
export function createUnconfiguredSttProvider() {
  return Object.freeze({
    name: 'unconfigured',
    configured: false,
    async transcribe() {
      throw new BrainError(
        'stt_not_configured',
        'No speech-to-text provider is configured on the brain server.',
        503,
        false,
      );
    },
  });
}

function buildMultipartBody({ audioBuffer, contentType, language, model }) {
  const boundary = `----va-stt-${crypto.randomBytes(12).toString('hex')}`;
  const ext = CONTENT_TYPE_EXTENSIONS[contentType] || 'audio';
  const parts = [];

  const pushField = (name, value) => {
    parts.push(Buffer.from(
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${name}"\r\n\r\n` +
      `${value}\r\n`,
      'utf8',
    ));
  };

  if (model) {
    pushField('model', model);
  }
  if (language) {
    pushField('language', language);
  }
  pushField('response_format', 'json');

  parts.push(Buffer.from(
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="file"; filename="audio.${ext}"\r\n` +
    `Content-Type: ${contentType}\r\n\r\n`,
    'utf8',
  ));
  parts.push(audioBuffer);
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));

  return {
    boundary,
    body: Buffer.concat(parts),
  };
}

function sanitizeTranscriptText(raw) {
  if (typeof raw !== 'string') {
    throw new BrainError(
      'stt_upstream_error',
      'STT provider returned an invalid transcript payload.',
      502,
      true,
    );
  }
  const cleaned = raw.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').trim();
  if (cleaned.length > MAX_TRANSCRIPT_CHARS) {
    return cleaned.slice(0, MAX_TRANSCRIPT_CHARS);
  }
  return cleaned;
}

/**
 * Bounded OpenAI-compatible STT client targeting POST /v1/audio/transcriptions.
 *
 * Uses node:http/node:https directly so TLS is enforced for remote hosts,
 * redirects are never followed, and API keys/audio/raw upstream errors are
 * never logged or forwarded to the client.
 */
export function createOpenAiSttProvider({
  baseUrl,
  apiKey = '',
  model = 'whisper-1',
  defaultLanguage = undefined,
  timeoutMs = DEFAULT_LIMITS.sttTimeoutMs,
  maxAudioBytes = DEFAULT_LIMITS.maxAudioBytes,
} = {}) {
  const normalizedBaseUrl = parseProviderBaseUrl(baseUrl);
  const parsedBase = new URL(normalizedBaseUrl);
  const endpointUrl = new URL(
    `${parsedBase.pathname.replace(/\/+$/, '')}/v1/audio/transcriptions`,
    parsedBase.origin,
  );
  const transport = endpointUrl.protocol === 'https:' ? https : http;
  const trimmedKey = typeof apiKey === 'string' ? apiKey.trim() : '';
  const validatedDefaultLang = validateSttLanguage(defaultLanguage);

  return Object.freeze({
    name: 'openai-compatible-stt',
    configured: true,
    async transcribe({ audioBuffer, contentType, language, signal } = {}) {
      if (!Buffer.isBuffer(audioBuffer) || audioBuffer.length === 0) {
        throw new BrainError(
          'invalid_request',
          'Audio payload must be non-empty.',
          400,
          false,
        );
      }
      if (audioBuffer.length > maxAudioBytes) {
        throw new BrainError(
          'payload_too_large',
          'Audio payload exceeds maximum allowed size.',
          413,
          false,
        );
      }
      const validType = validateAudioContentType(contentType);
      const validLang = validateSttLanguage(language) ?? validatedDefaultLang;

      const { boundary, body } = buildMultipartBody({
        audioBuffer,
        contentType: validType,
        language: validLang,
        model,
      });

      if (signal?.aborted) {
        throw new BrainError('turn_cancelled', 'STT request cancelled.', 499, false);
      }

      const started = monotonicMs();

      return await new Promise((resolve, reject) => {
        let settled = false;
        let timer = null;
        let req = null;
        let resRef = null;

        const finishError = (err) => {
          if (settled) {
            return;
          }
          settled = true;
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
          if (signal) {
            signal.removeEventListener('abort', onAbort);
          }
          if (resRef && !resRef.destroyed) {
            resRef.destroy();
          }
          if (req && !req.destroyed) {
            req.destroy();
          }
          reject(err);
        };

        const finishOk = (value) => {
          if (settled) {
            return;
          }
          settled = true;
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
          if (signal) {
            signal.removeEventListener('abort', onAbort);
          }
          resolve(value);
        };

        const onAbort = () => {
          finishError(new BrainError('turn_cancelled', 'STT request cancelled.', 499, false));
        };

        if (signal) {
          signal.addEventListener('abort', onAbort, { once: true });
        }

        timer = setTimeout(() => {
          finishError(
            new BrainError(
              'stt_timeout',
              'STT provider request exceeded deadline.',
              504,
              true,
            ),
          );
        }, timeoutMs);

        const headers = {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': String(body.length),
          Accept: 'application/json',
        };
        if (trimmedKey.length > 0) {
          headers.Authorization = `Bearer ${trimmedKey}`;
        }

        req = transport.request(
          {
            protocol: endpointUrl.protocol,
            hostname: endpointUrl.hostname,
            port: endpointUrl.port || (endpointUrl.protocol === 'https:' ? 443 : 80),
            path: `${endpointUrl.pathname}${endpointUrl.search}`,
            method: 'POST',
            headers,
          },
          (res) => {
            resRef = res;
            const status = res.statusCode ?? 0;
            const chunks = [];
            let totalBytes = 0;

            res.on('data', (chunk) => {
              totalBytes += chunk.length;
              if (totalBytes > MAX_RESPONSE_BYTES) {
                finishError(
                  new BrainError(
                    'stt_upstream_error',
                    'STT provider response exceeded size limit.',
                    502,
                    true,
                  ),
                );
                return;
              }
              chunks.push(chunk);
            });

            res.on('end', () => {
              if (settled) {
                return;
              }
              if (status < 200 || status >= 300) {
                finishError(
                  new BrainError(
                    status === 401 || status === 403
                      ? 'stt_auth_error'
                      : 'stt_upstream_error',
                    status === 401 || status === 403
                      ? 'STT provider rejected credentials.'
                      : 'STT provider returned an error response.',
                    status === 401 || status === 403 ? 502 : 502,
                    status >= 500 || status === 429,
                  ),
                );
                return;
              }

              let parsed;
              try {
                parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              } catch {
                finishError(
                  new BrainError(
                    'stt_upstream_error',
                    'STT provider returned invalid JSON.',
                    502,
                    true,
                  ),
                );
                return;
              }

              if (!parsed || typeof parsed !== 'object') {
                finishError(
                  new BrainError(
                    'stt_upstream_error',
                    'STT provider returned an invalid response object.',
                    502,
                    true,
                  ),
                );
                return;
              }

              try {
                const text = sanitizeTranscriptText(parsed.text);
                const durationMs = Math.max(0, Math.round(monotonicMs() - started));
                finishOk({
                  text,
                  language: typeof parsed.language === 'string'
                    ? parsed.language.slice(0, 16)
                    : (validLang ?? null),
                  duration_ms: durationMs,
                });
              } catch (err) {
                finishError(err);
              }
            });

            res.on('error', () => {
              finishError(
                new BrainError(
                  'stt_upstream_error',
                  'STT provider connection failed.',
                  502,
                  true,
                ),
              );
            });
          },
        );

        req.on('error', () => {
          finishError(
            new BrainError(
              'stt_upstream_error',
              'Failed to reach STT provider.',
              502,
              true,
            ),
          );
        });

        req.end(body);
      });
    },
  });
}
