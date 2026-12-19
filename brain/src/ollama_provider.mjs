import http from 'node:http';
import https from 'node:https';
import { StringDecoder } from 'node:string_decoder';

import {
  DEFAULT_LIMITS,
  DEFAULT_UPSTREAM_NUM_CTX,
  DEFAULT_UPSTREAM_NUM_PREDICT,
  DEFAULT_UPSTREAM_THINK,
  MAX_UPSTREAM_NUM_CTX,
  MAX_UPSTREAM_NUM_PREDICT,
  MIN_UPSTREAM_NUM_CTX,
  MIN_UPSTREAM_NUM_PREDICT,
  parseProviderBaseUrl,
  validateBoundedInteger,
  validateModelName,
  validateThinkFlag,
} from './config.mjs';
import {
  assertBoundedMessages,
  sanitizeModelName,
  sanitizeShortString,
  sanitizeTelemetry,
} from './diagnostics.mjs';
import { BrainError, createUnconfiguredProviderError } from './errors.mjs';

const MAX_TIMER_MS = 10 * 60 * 1000;

function monotonicMs() {
  return Number(process.hrtime.bigint()) / 1_000_000;
}

function classifyErrorOutcome(err, explicitOutcome) {
  if (explicitOutcome) {
    return explicitOutcome;
  }
  if (err instanceof BrainError) {
    if (err.code === 'turn_cancelled') {
      return 'cancelled';
    }
    if (err.code === 'output_limit_exceeded') {
      return 'output_limit_exceeded';
    }
    if (err.code === 'empty_output') {
      return 'empty_output';
    }
    if (err.code === 'auth_not_configured') {
      return 'auth_not_configured';
    }
    return 'upstream_error';
  }
  return 'internal_error';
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

/**
 * Default production provider when OLLAMA_BASE_URL / OLLAMA_MODEL are not both
 * explicitly configured. Never fabricates assistant output.
 */
export function createUnconfiguredProvider() {
  return Object.freeze({
    name: 'unconfigured',
    configured: false,
    async streamChat({ onTelemetry } = {}) {
      const telemetry = sanitizeTelemetry({
        outcome: 'auth_not_configured',
        timings_ms: { total: 0 },
      });
      emitTelemetrySafe(onTelemetry, telemetry);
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
 * - Per-request payload explicitly sets think and options.{num_predict, num_ctx}
 *   without mutating global model/NAS settings.
 * - Independent total, header, first-visible-content, and idle timers abort
 *   the controller and destroy the underlying socket.
 * - Raw chunks and thinking text never postpone first-visible-content timeout
 *   and thinking text is never stored, emitted, or logged (length only).
 * - done_reason === "length" fails with output_limit_exceeded preserving partial
 *   visible content; empty visible output with done fails with empty_output.
 * - Bounded sanitized telemetry is emitted on both success and failure.
 */
export function createOllamaProvider({
  baseUrl,
  model,
  think = DEFAULT_UPSTREAM_THINK,
  numPredict = DEFAULT_UPSTREAM_NUM_PREDICT,
  numCtx = DEFAULT_UPSTREAM_NUM_CTX,
  timeoutMs = DEFAULT_LIMITS.upstreamTimeoutMs,
  headerTimeoutMs = DEFAULT_LIMITS.upstreamHeaderTimeoutMs,
  firstContentTimeoutMs = DEFAULT_LIMITS.upstreamFirstContentTimeoutMs,
  idleTimeoutMs = DEFAULT_LIMITS.upstreamIdleTimeoutMs,
  maxLineBytes = DEFAULT_LIMITS.maxUpstreamLineBytes,
  maxContextMessages = DEFAULT_LIMITS.maxContextMessages,
  maxContextChars = DEFAULT_LIMITS.maxContextChars,
}) {
  const normalizedBaseUrl = parseProviderBaseUrl(baseUrl);
  const validatedModel = validateModelName(model);
  const validatedThink = validateThinkFlag(think, 'think');
  const validatedNumPredict = validateBoundedInteger(
    numPredict,
    MIN_UPSTREAM_NUM_PREDICT,
    MAX_UPSTREAM_NUM_PREDICT,
    'numPredict',
  );
  const validatedNumCtx = validateBoundedInteger(
    numCtx,
    MIN_UPSTREAM_NUM_CTX,
    MAX_UPSTREAM_NUM_CTX,
    'numCtx',
  );
  const validatedTimeoutMs = validateBoundedInteger(
    timeoutMs,
    1,
    MAX_TIMER_MS,
    'timeoutMs',
  );
  const validatedHeaderTimeoutMs = validateBoundedInteger(
    headerTimeoutMs,
    1,
    MAX_TIMER_MS,
    'headerTimeoutMs',
  );
  const validatedFirstContentTimeoutMs = validateBoundedInteger(
    firstContentTimeoutMs,
    1,
    MAX_TIMER_MS,
    'firstContentTimeoutMs',
  );
  const validatedIdleTimeoutMs = validateBoundedInteger(
    idleTimeoutMs,
    1,
    MAX_TIMER_MS,
    'idleTimeoutMs',
  );
  const validatedMaxLineBytes = validateBoundedInteger(
    maxLineBytes,
    1,
    1024 * 1024,
    'maxLineBytes',
  );
  const validatedMaxContextMessages = validateBoundedInteger(
    maxContextMessages,
    1,
    1000,
    'maxContextMessages',
  );
  const validatedMaxContextChars = validateBoundedInteger(
    maxContextChars,
    1,
    100000,
    'maxContextChars',
  );

  const endpoint = new URL(`${normalizedBaseUrl}/api/chat`);
  const transport = endpoint.protocol === 'https:' ? https : http;

  return Object.freeze({
    name: 'ollama',
    configured: true,
    async streamChat({ messages, signal, onDelta, onTelemetry, contextMeta } = {}) {
      const charCount = assertBoundedMessages(messages, {
        maxContextMessages: validatedMaxContextMessages,
        maxContextChars: validatedMaxContextChars,
      });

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
        think: validatedThink,
        options: {
          num_predict: validatedNumPredict,
          num_ctx: validatedNumCtx,
        },
        messages: messages.map((msg) => ({
          role: msg.role,
          content: msg.content,
        })),
      });
      const payloadBuffer = Buffer.from(payload, 'utf8');

      const startedAt = monotonicMs();
      const elapsedMs = () => Math.max(0, Math.round(monotonicMs() - startedAt));

      let returnedModel = null;
      let headersMs = null;
      let firstRawChunkMs = null;
      let firstVisibleMs = null;
      let rawBytes = 0;
      let thinkingChars = 0;
      let visibleChars = 0;
      let promptEvalCount = null;
      let evalCount = null;
      let totalDurationNs = null;
      let loadDurationNs = null;
      let promptEvalDurationNs = null;
      let evalDurationNs = null;
      let doneReason = null;
      let socketAborted = false;
      let socketDestroyed = false;
      let timeoutOutcome = null;

      const buildTelemetry = (outcome) => sanitizeTelemetry({
        requested: {
          model: validatedModel,
          think: validatedThink,
          options: {
            num_predict: validatedNumPredict,
            num_ctx: validatedNumCtx,
          },
        },
        returned_model: returnedModel,
        context: contextMeta
          ? {
            message_count: contextMeta.messageCount ?? messages.length,
            char_count: contextMeta.charCount ?? charCount,
            truncated: contextMeta.truncated ?? false,
            dropped_messages: contextMeta.droppedMessages ?? 0,
          }
          : {
            message_count: messages.length,
            char_count: charCount,
            truncated: false,
            dropped_messages: 0,
          },
        timings_ms: {
          headers: headersMs,
          first_raw_chunk: firstRawChunkMs,
          first_visible: firstVisibleMs,
          total: elapsedMs(),
        },
        counts: {
          raw_bytes: rawBytes,
          thinking_chars: thinkingChars,
          visible_chars: visibleChars,
          prompt_eval_count: promptEvalCount,
          eval_count: evalCount,
        },
        durations_ns: {
          total: totalDurationNs,
          load: loadDurationNs,
          prompt_eval: promptEvalDurationNs,
          eval: evalDurationNs,
        },
        done_reason: doneReason,
        outcome,
        socket: {
          aborted: socketAborted,
          destroyed: socketDestroyed,
        },
      });

      const controller = new AbortController();
      const unlinkCaller = linkAbortSignals(signal, controller);

      let totalTimer = null;
      let headerTimer = null;
      let firstContentTimer = null;
      let idleTimer = null;

      const clearHeaderTimer = () => {
        if (headerTimer !== null) {
          clearTimeout(headerTimer);
          headerTimer = null;
        }
      };

      const clearFirstContentTimer = () => {
        if (firstContentTimer !== null) {
          clearTimeout(firstContentTimer);
          firstContentTimer = null;
        }
      };

      const clearIdleTimer = () => {
        if (idleTimer !== null) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
      };

      const clearTimers = () => {
        if (totalTimer !== null) {
          clearTimeout(totalTimer);
          totalTimer = null;
        }
        clearHeaderTimer();
        clearFirstContentTimer();
        clearIdleTimer();
      };

      const resetIdleTimer = () => {
        clearIdleTimer();
        idleTimer = setTimeout(() => {
          timeoutOutcome = 'timeout_idle';
          controller.abort(
            new BrainError(
              'provider_unavailable',
              'Upstream model stream timed out while idle.',
              504,
              true,
            ),
          );
        }, validatedIdleTimeoutMs);
      };

      if (controller.signal.aborted) {
        unlinkCaller();
        const reason = controller.signal.reason;
        socketAborted = true;
        const telemetry = buildTelemetry(classifyErrorOutcome(reason, null));
        emitTelemetrySafe(onTelemetry, telemetry);
        throw reason;
      }

      try {
        return await new Promise((resolve, reject) => {
          let settled = false;
          let activeReq = null;
          let activeRes = null;
          let activeSocket = null;
          let sawDone = false;

          const trackSocket = (socket) => {
            if (!socket || activeSocket === socket) {
              return;
            }
            activeSocket = socket;
            if (socket.destroyed) {
              socketDestroyed = true;
            }
            socket.once('close', () => {
              if (socket.destroyed) {
                socketDestroyed = true;
              }
            });
          };

          const destroyStreams = (err, markAborted = false) => {
            if (markAborted) {
              socketAborted = true;
            }
            if (activeRes && !activeRes.destroyed) {
              socketDestroyed = true;
              activeRes.destroy(err);
            } else if (activeRes?.destroyed) {
              socketDestroyed = true;
            }
            if (activeReq && !activeReq.destroyed) {
              socketDestroyed = true;
              activeReq.destroy(err);
            } else if (activeReq?.destroyed) {
              socketDestroyed = true;
            }
            if (activeSocket && !activeSocket.destroyed) {
              socketDestroyed = true;
              activeSocket.destroy(err);
            } else if (activeSocket?.destroyed) {
              socketDestroyed = true;
            }
          };

          const finish = (err = null, explicitOutcome = null) => {
            if (settled) {
              return;
            }
            settled = true;
            clearTimers();
            controller.signal.removeEventListener('abort', onAbort);
            const outcome = err
              ? classifyErrorOutcome(err, explicitOutcome ?? timeoutOutcome)
              : 'completed';
            const telemetry = buildTelemetry(outcome);
            emitTelemetrySafe(onTelemetry, telemetry);
            if (err) {
              reject(err);
            } else {
              resolve(telemetry);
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
            destroyStreams(err, true);
            finish(err, timeoutOutcome);
          };

          controller.signal.addEventListener('abort', onAbort, { once: true });

          totalTimer = setTimeout(() => {
            timeoutOutcome = 'timeout_total';
            controller.abort(
              new BrainError(
                'provider_unavailable',
                'Upstream model request exceeded total deadline.',
                504,
                true,
              ),
            );
          }, validatedTimeoutMs);

          headerTimer = setTimeout(() => {
            timeoutOutcome = 'timeout_headers';
            controller.abort(
              new BrainError(
                'provider_unavailable',
                'Upstream model response headers timed out.',
                504,
                true,
              ),
            );
          }, validatedHeaderTimeoutMs);

          firstContentTimer = setTimeout(() => {
            timeoutOutcome = 'timeout_first_visible';
            controller.abort(
              new BrainError(
                'provider_unavailable',
                'Upstream model did not produce visible content before the deadline.',
                504,
                true,
              ),
            );
          }, validatedFirstContentTimeoutMs);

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
              if (res.socket) {
                trackSocket(res.socket);
              }
              if (settled || controller.signal.aborted) {
                destroyStreams(abortError(), true);
                return;
              }

              headersMs = elapsedMs();
              clearHeaderTimer();
              resetIdleTimer();

              const statusCode = res.statusCode ?? 0;
              if (statusCode < 200 || statusCode >= 300) {
                res.resume();
                destroyStreams(null, false);
                finish(
                  new BrainError(
                    'provider_unavailable',
                    'Upstream model provider returned an error response.',
                    502,
                    statusCode >= 500 || statusCode === 429,
                  ),
                  'upstream_error',
                );
                return;
              }

              const decoder = new StringDecoder('utf8');
              let buffer = '';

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

                if (typeof parsed.model === 'string') {
                  const candidate = sanitizeModelName(parsed.model);
                  if (candidate) {
                    returnedModel = candidate;
                  }
                }

                if (parsed.message && typeof parsed.message === 'object') {
                  // Count thinking length only; never store, emit, or log thinking text.
                  if (
                    typeof parsed.message.thinking === 'string' &&
                    parsed.message.thinking.length > 0
                  ) {
                    thinkingChars += parsed.message.thinking.length;
                  }

                  if (
                    typeof parsed.message.content === 'string' &&
                    parsed.message.content.length > 0
                  ) {
                    if (controller.signal.aborted || settled) {
                      return;
                    }
                    if (firstVisibleMs === null) {
                      firstVisibleMs = elapsedMs();
                      clearFirstContentTimer();
                    }
                    visibleChars += parsed.message.content.length;
                    onDelta(parsed.message.content);
                    if (controller.signal.aborted || settled) {
                      return;
                    }
                  }
                }

                if (parsed.done === true) {
                  sawDone = true;
                  clearIdleTimer();
                  clearFirstContentTimer();
                  doneReason = sanitizeShortString(parsed.done_reason);
                  if (typeof parsed.prompt_eval_count === 'number') {
                    promptEvalCount = parsed.prompt_eval_count;
                  }
                  if (typeof parsed.eval_count === 'number') {
                    evalCount = parsed.eval_count;
                  }
                  if (typeof parsed.total_duration === 'number') {
                    totalDurationNs = parsed.total_duration;
                  }
                  if (typeof parsed.load_duration === 'number') {
                    loadDurationNs = parsed.load_duration;
                  }
                  if (typeof parsed.prompt_eval_duration === 'number') {
                    promptEvalDurationNs = parsed.prompt_eval_duration;
                  }
                  if (typeof parsed.eval_duration === 'number') {
                    evalDurationNs = parsed.eval_duration;
                  }

                  if (doneReason === 'length') {
                    throw new BrainError(
                      'output_limit_exceeded',
                      'Upstream model response hit the configured output limit.',
                      502,
                      false,
                    );
                  }
                  if (visibleChars === 0) {
                    throw new BrainError(
                      'empty_output',
                      'Upstream model finished without producing visible output.',
                      502,
                      false,
                    );
                  }
                }
              };

              res.on('data', (chunk) => {
                if (settled || controller.signal.aborted || sawDone) {
                  return;
                }
                if (chunk.byteLength > 0 && firstRawChunkMs === null) {
                  firstRawChunkMs = elapsedMs();
                }
                rawBytes += chunk.byteLength;
                resetIdleTimer();
                buffer += decoder.write(chunk);

                let newlineIndex = buffer.indexOf('\n');
                while (newlineIndex !== -1) {
                  const line = buffer.slice(0, newlineIndex);
                  buffer = buffer.slice(newlineIndex + 1);
                  if (Buffer.byteLength(line, 'utf8') > validatedMaxLineBytes) {
                    const err = new BrainError(
                      'provider_unavailable',
                      'Upstream model response exceeded line size limit.',
                      502,
                      false,
                    );
                    destroyStreams(err, true);
                    finish(err, 'upstream_error');
                    return;
                  }
                  try {
                    handleLine(line);
                  } catch (err) {
                    destroyStreams(err, true);
                    finish(err, classifyErrorOutcome(err, null));
                    return;
                  }
                  if (settled || controller.signal.aborted) {
                    return;
                  }
                  if (sawDone) {
                    return;
                  }
                  newlineIndex = buffer.indexOf('\n');
                }

                if (Buffer.byteLength(buffer, 'utf8') > validatedMaxLineBytes) {
                  const err = new BrainError(
                    'provider_unavailable',
                    'Upstream model response exceeded line size limit.',
                    502,
                    false,
                  );
                  destroyStreams(err, true);
                  finish(err, 'upstream_error');
                }
              });

              res.on('end', () => {
                if (settled) {
                  return;
                }
                if (controller.signal.aborted) {
                  finish(abortError(), timeoutOutcome);
                  return;
                }
                buffer += decoder.end();
                try {
                  if (!sawDone && buffer.trim().length > 0) {
                    handleLine(buffer);
                  }
                } catch (err) {
                  destroyStreams(err, false);
                  finish(err, classifyErrorOutcome(err, null));
                  return;
                }
                if (settled || controller.signal.aborted) {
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
                    'upstream_error',
                  );
                  return;
                }
                finish();
              });

              res.on('error', () => {
                if (settled) {
                  return;
                }
                if (controller.signal.aborted) {
                  finish(abortError(), timeoutOutcome);
                  return;
                }
                finish(
                  new BrainError(
                    'provider_unavailable',
                    'Upstream model stream connection failed.',
                    502,
                    true,
                  ),
                  'upstream_error',
                );
              });

              res.on('close', () => {
                if (activeSocket?.destroyed || res.destroyed) {
                  socketDestroyed = true;
                }
                if (!settled && !sawDone) {
                  if (controller.signal.aborted) {
                    finish(abortError(), timeoutOutcome);
                  } else {
                    finish(
                      new BrainError(
                        'provider_unavailable',
                        'Upstream model stream closed unexpectedly.',
                        502,
                        true,
                      ),
                      'upstream_error',
                    );
                  }
                }
              });
            },
          );

          activeReq.on('socket', trackSocket);

          activeReq.on('error', () => {
            if (settled) {
              return;
            }
            if (controller.signal.aborted) {
              finish(abortError(), timeoutOutcome);
              return;
            }
            finish(
              new BrainError(
                'provider_unavailable',
                'Upstream model provider is unavailable.',
                502,
                true,
              ),
              'upstream_error',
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
