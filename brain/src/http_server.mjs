import http from 'node:http';

import { DEFAULT_LIMITS } from './config.mjs';
import { BrainError, toErrorResponseBody } from './errors.mjs';
import { SessionStore } from './store.mjs';

const CURSOR_PATTERN = /^(?:0|[1-9][0-9]*)$/;
const SESSION_PATH = /^\/v1\/sessions\/([^/]+)$/;
const TURNS_PATH = /^\/v1\/sessions\/([^/]+)\/turns$/;
const TURN_SNAPSHOT_PATH = /^\/v1\/sessions\/([^/]+)\/turns\/([^/]+)$/;
const TURN_EVENTS_PATH = /^\/v1\/sessions\/([^/]+)\/turns\/([^/]+)\/events$/;
const TURN_CANCEL_PATH = /^\/v1\/sessions\/([^/]+)\/turns\/([^/]+)\/cancel$/;

function writeJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function formatSseEvent(event) {
  return `id: ${event.event_id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

function decodeSegment(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new BrainError(
      'invalid_request',
      'Malformed URL path parameter.',
      400,
      false,
    );
  }
}

function parseStrictCursorValue(raw, sourceLabel) {
  if (typeof raw !== 'string' || !CURSOR_PATTERN.test(raw)) {
    throw new BrainError(
      'invalid_request',
      `Invalid ${sourceLabel} cursor; expected a non-negative integer.`,
      400,
      false,
    );
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new BrainError(
      'invalid_request',
      `Invalid ${sourceLabel} cursor; integer is out of range.`,
      400,
      false,
    );
  }
  return value;
}

function parseEventCursor(req, url) {
  const hasHeader = Object.prototype.hasOwnProperty.call(
    req.headers,
    'last-event-id',
  );
  const rawHeader = req.headers['last-event-id'];
  const headerValue = hasHeader
    ? Array.isArray(rawHeader)
      ? null
      : parseStrictCursorValue(rawHeader, 'Last-Event-ID')
    : null;

  if (hasHeader && Array.isArray(rawHeader)) {
    throw new BrainError(
      'invalid_request',
      'Multiple Last-Event-ID headers are not allowed.',
      400,
      false,
    );
  }

  const queryValues = url.searchParams.getAll('last_event_id');
  if (queryValues.length > 1) {
    throw new BrainError(
      'invalid_request',
      'Multiple last_event_id query parameters are not allowed.',
      400,
      false,
    );
  }
  const queryValue = queryValues.length === 1
    ? parseStrictCursorValue(queryValues[0], 'last_event_id')
    : null;

  if (headerValue !== null && queryValue !== null && headerValue !== queryValue) {
    throw new BrainError(
      'invalid_request',
      'Last-Event-ID header and last_event_id query parameter must match.',
      400,
      false,
    );
  }

  return headerValue ?? queryValue ?? 0;
}

function readJsonBody(req, maxBytes, { allowEmpty = false } = {}) {
  return new Promise((resolve, reject) => {
    let totalBytes = 0;
    const chunks = [];
    let finished = false;

    const fail = (err) => {
      if (finished) {
        return;
      }
      finished = true;
      reject(err);
    };

    req.on('data', (chunk) => {
      if (finished) {
        return;
      }
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        req.resume();
        fail(
          new BrainError(
            'history_limit_exceeded',
            `Request body exceeds the ${maxBytes}-byte limit.`,
            413,
            false,
          ),
        );
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (finished) {
        return;
      }
      finished = true;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (raw.trim().length === 0) {
        if (allowEmpty) {
          resolve({});
          return;
        }
        reject(
          new BrainError(
            'invalid_request',
            'Request body must be a JSON object.',
            400,
            false,
          ),
        );
        return;
      }

      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        reject(
          new BrainError(
            'invalid_request',
            'Request body contains invalid JSON.',
            400,
            false,
          ),
        );
        return;
      }

      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        reject(
          new BrainError(
            'invalid_request',
            'Request body must be a JSON object.',
            400,
            false,
          ),
        );
        return;
      }

      resolve(parsed);
    });

    req.on('error', () => {
      fail(
        new BrainError(
          'invalid_request',
          'Failed to read request body.',
          400,
          false,
        ),
      );
    });
  });
}

function assertAllowedKeys(obj, allowedKeys) {
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) {
      throw new BrainError(
        'invalid_request',
        'Request body contains an unsupported field.',
        400,
        false,
      );
    }
  }
}

const EMPTY_BODY_KEYS = new Set();
const TURN_BODY_KEYS = new Set(['turn_id', 'text']);

/**
 * Creates a Node 20 HTTP server implementing the minimal BRR-80 brain API.
 */
export function createBrainServer({
  provider,
  limits = DEFAULT_LIMITS,
  clock = () => Date.now(),
  onLog = () => {},
}) {
  const effectiveLimits = { ...DEFAULT_LIMITS, ...limits };
  const store = new SessionStore({
    provider,
    limits: effectiveLimits,
    clock,
    onLog,
  });

  const server = http.createServer(async (req, res) => {
    try {
      const method = req.method || 'GET';
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = url.pathname;

      if (pathname === '/healthz') {
        if (method !== 'GET') {
          throw new BrainError(
            'method_not_allowed',
            'Method not allowed for /healthz.',
            405,
            false,
          );
        }
        writeJson(res, 200, {
          status: 'ok',
          provider_configured: Boolean(provider.configured),
          limits: {
            max_input_length: effectiveLimits.maxInputLength,
            max_assistant_chars: effectiveLimits.maxAssistantChars,
            max_context_messages: effectiveLimits.maxContextMessages,
            max_context_chars: effectiveLimits.maxContextChars,
            max_history_messages: effectiveLimits.maxHistoryMessages,
            max_history_chars: effectiveLimits.maxHistoryChars,
            max_concurrent_turns: effectiveLimits.maxConcurrentTurns,
            upstream_timeout_ms: effectiveLimits.upstreamTimeoutMs,
            upstream_header_timeout_ms: effectiveLimits.upstreamHeaderTimeoutMs,
            upstream_first_content_timeout_ms: effectiveLimits.upstreamFirstContentTimeoutMs,
            upstream_idle_timeout_ms: effectiveLimits.upstreamIdleTimeoutMs,
            session_ttl_ms: effectiveLimits.sessionTtlMs,
            max_replay_events_per_turn: effectiveLimits.maxReplayEventsPerTurn,
            max_request_body_bytes: effectiveLimits.maxRequestBodyBytes,
          },
        });
        return;
      }

      if (pathname === '/v1/sessions') {
        if (method !== 'POST') {
          throw new BrainError(
            'method_not_allowed',
            'Method not allowed for /v1/sessions.',
            405,
            false,
          );
        }
        const body = await readJsonBody(
          req,
          effectiveLimits.maxRequestBodyBytes,
          { allowEmpty: true },
        );
        assertAllowedKeys(body, EMPTY_BODY_KEYS);
        const session = store.createSession();
        writeJson(res, 201, session);
        return;
      }

      let match = SESSION_PATH.exec(pathname);
      if (match) {
        if (method !== 'GET') {
          throw new BrainError(
            'method_not_allowed',
            'Method not allowed for session snapshot.',
            405,
            false,
          );
        }
        const sessionId = decodeSegment(match[1]);
        writeJson(res, 200, store.getSessionSnapshot(sessionId));
        return;
      }

      match = TURNS_PATH.exec(pathname);
      if (match) {
        if (method !== 'POST') {
          throw new BrainError(
            'method_not_allowed',
            'Method not allowed for turns endpoint.',
            405,
            false,
          );
        }
        const sessionId = decodeSegment(match[1]);
        const body = await readJsonBody(
          req,
          effectiveLimits.maxRequestBodyBytes,
          { allowEmpty: false },
        );
        assertAllowedKeys(body, TURN_BODY_KEYS);
        const result = store.submitTurn(sessionId, {
          turnId: body.turn_id,
          text: body.text,
        });
        writeJson(res, result.duplicate ? 200 : 202, {
          ...result.turn,
          duplicate: result.duplicate,
        });
        return;
      }

      match = TURN_CANCEL_PATH.exec(pathname);
      if (match) {
        if (method !== 'POST') {
          throw new BrainError(
            'method_not_allowed',
            'Method not allowed for turn cancel endpoint.',
            405,
            false,
          );
        }
        const sessionId = decodeSegment(match[1]);
        const turnId = decodeSegment(match[2]);
        const body = await readJsonBody(
          req,
          effectiveLimits.maxRequestBodyBytes,
          { allowEmpty: true },
        );
        assertAllowedKeys(body, EMPTY_BODY_KEYS);
        const result = store.cancelTurn(sessionId, turnId);
        writeJson(res, 200, {
          ...result.turn,
          cancelled: result.cancelled,
        });
        return;
      }

      match = TURN_EVENTS_PATH.exec(pathname);
      if (match) {
        if (method !== 'GET') {
          throw new BrainError(
            'method_not_allowed',
            'Method not allowed for turn events endpoint.',
            405,
            false,
          );
        }
        const sessionId = decodeSegment(match[1]);
        const turnId = decodeSegment(match[2]);
        const cursor = parseEventCursor(req, url);

        let closed = false;
        let keepaliveTimer = null;
        let unsubscribe = () => {};

        const closeListener = () => {
          if (closed) {
            return;
          }
          closed = true;
          if (keepaliveTimer !== null) {
            clearInterval(keepaliveTimer);
            keepaliveTimer = null;
          }
          unsubscribe();
          if (!res.writableEnded) {
            res.end();
          }
        };

        const listener = {
          send(event) {
            if (!closed && !res.writableEnded && !res.destroyed) {
              res.write(formatSseEvent(event));
            }
          },
          close() {
            closeListener();
          },
        };

        const subscription = store.subscribeToTurn(
          sessionId,
          turnId,
          cursor,
          listener,
        );
        unsubscribe = subscription.unsubscribe;

        // Disconnecting an SSE listener closes only this listener and must NOT
        // cancel the upstream turn during the reconnect window.
        req.on('close', closeListener);
        res.on('close', closeListener);

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
          'X-Content-Type-Options': 'nosniff',
        });
        res.flushHeaders();

        for (const event of subscription.replayEvents) {
          if (closed) {
            break;
          }
          res.write(formatSseEvent(event));
        }

        if (subscription.alreadyTerminal) {
          closeListener();
          return;
        }

        keepaliveTimer = setInterval(() => {
          if (!closed && !res.writableEnded && !res.destroyed) {
            res.write(': keepalive\n\n');
          }
        }, effectiveLimits.sseKeepaliveIntervalMs);
        if (typeof keepaliveTimer.unref === 'function') {
          keepaliveTimer.unref();
        }
        return;
      }

      match = TURN_SNAPSHOT_PATH.exec(pathname);
      if (match) {
        if (method !== 'GET') {
          throw new BrainError(
            'method_not_allowed',
            'Method not allowed for turn snapshot endpoint.',
            405,
            false,
          );
        }
        const sessionId = decodeSegment(match[1]);
        const turnId = decodeSegment(match[2]);
        writeJson(res, 200, store.getTurnSnapshot(sessionId, turnId));
        return;
      }

      throw new BrainError('not_found', 'Endpoint not found.', 404, false);
    } catch (error) {
      if (res.headersSent) {
        if (!res.writableEnded) {
          res.end();
        }
        return;
      }
      const statusCode = error instanceof BrainError ? error.statusCode : 500;
      writeJson(res, statusCode, toErrorResponseBody(error));
    }
  });

  server.headersTimeout = effectiveLimits.serverHeadersTimeoutMs;
  server.requestTimeout = effectiveLimits.serverRequestTimeoutMs;
  server.keepAliveTimeout = effectiveLimits.serverKeepAliveTimeoutMs;

  return {
    server,
    store,
    async close() {
      store.shutdown();
      await new Promise((resolve) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close(() => resolve());
        if (typeof server.closeIdleConnections === 'function') {
          server.closeIdleConnections();
        }
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections();
        }
      });
      if (typeof provider.close === 'function') {
        const closeTimeoutMs = effectiveLimits.providerCloseTimeoutMs;
        let timer = null;
        try {
          await Promise.race([
            Promise.resolve(provider.close()),
            new Promise((resolve) => {
              timer = setTimeout(resolve, closeTimeoutMs);
              if (typeof timer.unref === 'function') {
                timer.unref();
              }
            }),
          ]);
        } catch {
          // Provider close failures must not prevent bounded server shutdown.
        } finally {
          if (timer !== null) {
            clearTimeout(timer);
          }
        }
      }
    },
  };
}
