import http from 'node:http';
import https from 'node:https';
import { StringDecoder } from 'node:string_decoder';

import {
  DEFAULT_LIMITS,
  parseProviderBaseUrl,
  validateModelName,
} from './config.mjs';
import { BrainError, createUnconfiguredProviderError } from './errors.mjs';

/**
 * Default production provider when OLLAMA_BASE_URL / OLLAMA_MODEL are not both
 * explicitly configured. Never fabricates assistant output.
 */
export function createUnconfiguredProvider() {
  return Object.freeze({
    name: 'unconfigured',
    configured: false,
    async streamChat() {
      throw createUnconfiguredProviderError();
    },
  });
}

function linkAbortSignals(callerSignal, controller) {
  if (!callerSignal) {
    return () => {};
  }
  const onAbort = () => {
    const reason = callerSignal.reason instanceof Error
      ? callerSignal.reason
      : new BrainError('turn_cancelled', 'Request was cancelled.', 499, false);
    controller.abort(reason);
  };
  if (callerSignal.aborted) {
    onAbort();
    return () => {};
  }
  callerSignal.addEventListener('abort', onAbort, { once: true });
  return () => {
    callerSignal.removeEventListener('abort', onAbort);
  };
}

/**
 * Generic native Ollama `/api/chat` NDJSON streaming adapter.
 *
 * Uses node:http/node:https directly so:
 * - TLS is enforced for non-loopback hosts via parseProviderBaseUrl.
 * - Redirects are never followed automatically.
 * - AbortController cancellation destroys sockets even during stalled headers
 *   or stalled response bodies.
 * - Upstream errors are sanitized before surfacing to clients.
 */
export function createOllamaProvider({
  baseUrl,
  model,
  timeoutMs = DEFAULT_LIMITS.upstreamTimeoutMs,
  idleTimeoutMs = DEFAULT_LIMITS.upstreamIdleTimeoutMs,
  maxLineBytes = DEFAULT_LIMITS.maxUpstreamLineBytes,
}) {
  const normalizedBaseUrl = parseProviderBaseUrl(baseUrl);
  const validatedModel = validateModelName(model);
  const endpoint = new URL(`${normalizedBaseUrl}/api/chat`);
  const transport = endpoint.protocol === 'https:' ? https : http;

  return Object.freeze({
    name: 'ollama',
    configured: true,
    async streamChat({ messages, signal, onDelta }) {
      if (!Array.isArray(messages) || messages.length === 0) {
        throw new BrainError(
          'invalid_request',
          'Chat request requires at least one message.',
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

      const payload = JSON.stringify({
        model: validatedModel,
        stream: true,
        messages: messages.map((msg) => ({
          role: msg.role,
          content: msg.content,
        })),
      });
      const payloadBuffer = Buffer.from(payload, 'utf8');

      const controller = new AbortController();
      const unlinkCaller = linkAbortSignals(signal, controller);

      let deadlineTimer = null;
      let idleTimer = null;

      const clearTimers = () => {
        if (deadlineTimer !== null) {
          clearTimeout(deadlineTimer);
          deadlineTimer = null;
        }
        if (idleTimer !== null) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
      };

      const resetIdleTimer = () => {
        if (idleTimer !== null) {
          clearTimeout(idleTimer);
        }
        idleTimer = setTimeout(() => {
          controller.abort(
            new BrainError(
              'provider_unavailable',
              'Upstream model stream timed out.',
              504,
              true,
            ),
          );
        }, idleTimeoutMs);
      };

      if (controller.signal.aborted) {
        unlinkCaller();
        throw controller.signal.reason;
      }

      try {
        await new Promise((resolve, reject) => {
          let settled = false;
          let activeReq = null;
          let activeRes = null;

          const finish = (err = null) => {
            if (settled) {
              return;
            }
            settled = true;
            clearTimers();
            controller.signal.removeEventListener('abort', onAbort);
            if (err) {
              reject(err);
            } else {
              resolve();
            }
          };

          const destroyStreams = (err) => {
            if (activeRes && !activeRes.destroyed) {
              activeRes.destroy(err);
            }
            if (activeReq && !activeReq.destroyed) {
              activeReq.destroy(err);
            }
          };

          const abortError = () => {
            const reason = controller.signal.reason;
            if (reason instanceof BrainError) {
              return reason;
            }
            return new BrainError(
              'provider_unavailable',
              'Upstream model request was cancelled.',
              499,
              false,
            );
          };

          const onAbort = () => {
            const err = abortError();
            destroyStreams(err);
            finish(err);
          };

          controller.signal.addEventListener('abort', onAbort, { once: true });

          deadlineTimer = setTimeout(() => {
            controller.abort(
              new BrainError(
                'provider_unavailable',
                'Upstream model request exceeded deadline.',
                504,
                true,
              ),
            );
          }, timeoutMs);
          resetIdleTimer();

          activeReq = transport.request(
            endpoint,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json; charset=utf-8',
                'Content-Length': payloadBuffer.byteLength,
                Accept: 'application/x-ndjson, application/json',
              },
            },
            (res) => {
              activeRes = res;
              if (settled || controller.signal.aborted) {
                destroyStreams(abortError());
                return;
              }

              resetIdleTimer();

              const statusCode = res.statusCode ?? 0;
              if (statusCode < 200 || statusCode >= 300) {
                res.resume();
                res.destroy();
                finish(
                  new BrainError(
                    'provider_unavailable',
                    'Upstream model provider returned an error response.',
                    502,
                    statusCode >= 500 || statusCode === 429,
                  ),
                );
                return;
              }

              const decoder = new StringDecoder('utf8');
              let buffer = '';
              let sawDone = false;

              const handleLine = (rawLine) => {
                const line = rawLine.endsWith('\r')
                  ? rawLine.slice(0, -1)
                  : rawLine;
                if (line.trim().length === 0) {
                  return;
                }

                let parsed;
                try {
                  parsed = JSON.parse(line);
                } catch {
                  throw new BrainError(
                    'provider_unavailable',
                    'Upstream model provider returned invalid stream data.',
                    502,
                    false,
                  );
                }

                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                  throw new BrainError(
                    'provider_unavailable',
                    'Upstream model provider returned invalid stream data.',
                    502,
                    false,
                  );
                }

                if (typeof parsed.error === 'string' && parsed.error.length > 0) {
                  throw new BrainError(
                    'provider_unavailable',
                    'Upstream model provider reported an error.',
                    502,
                    true,
                  );
                }

                if (
                  parsed.message &&
                  typeof parsed.message === 'object' &&
                  typeof parsed.message.content === 'string' &&
                  parsed.message.content.length > 0
                ) {
                  if (controller.signal.aborted || settled) {
                    return;
                  }
                  onDelta(parsed.message.content);
                }

                if (parsed.done === true) {
                  sawDone = true;
                }
              };

              res.on('data', (chunk) => {
                if (settled || controller.signal.aborted) {
                  return;
                }
                resetIdleTimer();
                buffer += decoder.write(chunk);

                let newlineIndex = buffer.indexOf('\n');
                while (newlineIndex !== -1) {
                  const line = buffer.slice(0, newlineIndex);
                  buffer = buffer.slice(newlineIndex + 1);
                  if (Buffer.byteLength(line, 'utf8') > maxLineBytes) {
                    const err = new BrainError(
                      'provider_unavailable',
                      'Upstream model response exceeded line size limit.',
                      502,
                      false,
                    );
                    destroyStreams(err);
                    finish(err);
                    return;
                  }
                  try {
                    handleLine(line);
                  } catch (err) {
                    destroyStreams(err);
                    finish(err);
                    return;
                  }
                  if (settled || controller.signal.aborted) {
                    return;
                  }
                  newlineIndex = buffer.indexOf('\n');
                }

                if (Buffer.byteLength(buffer, 'utf8') > maxLineBytes) {
                  const err = new BrainError(
                    'provider_unavailable',
                    'Upstream model response exceeded line size limit.',
                    502,
                    false,
                  );
                  destroyStreams(err);
                  finish(err);
                }
              });

              res.on('end', () => {
                if (settled) {
                  return;
                }
                if (controller.signal.aborted) {
                  finish(abortError());
                  return;
                }
                buffer += decoder.end();
                try {
                  if (buffer.trim().length > 0) {
                    handleLine(buffer);
                  }
                } catch (err) {
                  finish(err);
                  return;
                }
                if (!sawDone) {
                  finish(
                    new BrainError(
                      'provider_unavailable',
                      'Upstream model stream ended before completion.',
                      502,
                      true,
                    ),
                  );
                  return;
                }
                finish();
              });

              res.on('error', () => {
                if (controller.signal.aborted) {
                  finish(abortError());
                  return;
                }
                finish(
                  new BrainError(
                    'provider_unavailable',
                    'Upstream model stream connection failed.',
                    502,
                    true,
                  ),
                );
              });

              res.on('close', () => {
                if (!settled && !sawDone) {
                  if (controller.signal.aborted) {
                    finish(abortError());
                  } else {
                    finish(
                      new BrainError(
                        'provider_unavailable',
                        'Upstream model stream closed unexpectedly.',
                        502,
                        true,
                      ),
                    );
                  }
                }
              });
            },
          );

          activeReq.on('error', () => {
            if (controller.signal.aborted) {
              finish(abortError());
              return;
            }
            finish(
              new BrainError(
                'provider_unavailable',
                'Upstream model provider is unavailable.',
                502,
                true,
              ),
            );
          });

          activeReq.end(payloadBuffer);
        });
      } finally {
        clearTimers();
        unlinkCaller();
      }
    },
  });
}
