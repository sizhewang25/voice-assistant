import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

import {
  DEFAULT_LIMITS,
  DEFAULT_UPSTREAM_NUM_CTX,
  DEFAULT_UPSTREAM_NUM_PREDICT,
  DEFAULT_UPSTREAM_THINK,
  loadConfig,
} from '../src/config.mjs';
import { selectRequestContext } from '../src/diagnostics.mjs';
import { createBrainServer } from '../src/http_server.mjs';
import {
  createOllamaProvider,
  createUnconfiguredProvider,
} from '../src/ollama_provider.mjs';

async function listenLocalServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}`,
    async close() {
      await new Promise((resolve) => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections();
        }
      });
    },
  };
}

async function startBrain(options) {
  const brain = createBrainServer(options);
  await new Promise((resolve) => brain.server.listen(0, '127.0.0.1', resolve));
  const addr = brain.server.address();
  return {
    ...brain,
    baseUrl: `http://127.0.0.1:${addr.port}`,
  };
}

function httpRequest(baseUrl, path, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, baseUrl);
    const bodyBuf = body === null ? null : Buffer.from(body, 'utf8');
    const req = http.request(
      url,
      {
        method,
        headers: {
          ...(bodyBuf ? { 'Content-Length': bodyBuf.byteLength } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode, headers: res.headers, text });
        });
      },
    );
    req.on('error', reject);
    if (bodyBuf) {
      req.end(bodyBuf);
    } else {
      req.end();
    }
  });
}

function parseSseFrames(text) {
  const frames = [];
  for (const block of text.split('\n\n')) {
    if (!block.trim() || block.startsWith(':')) {
      continue;
    }
    let id = null;
    let event = null;
    const dataLines = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('id:')) {
        id = line.slice(3).trim();
      } else if (line.startsWith('event:')) {
        event = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length > 0) {
      frames.push({
        id: id === null ? null : Number.parseInt(id, 10),
        event,
        data: JSON.parse(dataLines.join('\n')),
      });
    }
  }
  return frames;
}

test('loadConfig sets exact upstream generation budgets and validates bounded overrides', () => {
  const defaults = loadConfig({});
  assert.equal(defaults.ollamaThink, false);
  assert.equal(defaults.ollamaNumPredict, 128);
  assert.equal(defaults.ollamaNumCtx, 4096);
  assert.equal(DEFAULT_UPSTREAM_THINK, false);
  assert.equal(DEFAULT_UPSTREAM_NUM_PREDICT, 128);
  assert.equal(DEFAULT_UPSTREAM_NUM_CTX, 4096);
  assert.equal(defaults.limits.maxContextMessages, 16);
  assert.equal(defaults.limits.maxContextChars, 4000);
  assert.equal(defaults.limits.upstreamTimeoutMs, 60000);
  assert.equal(defaults.limits.upstreamHeaderTimeoutMs, 25000);
  assert.equal(defaults.limits.upstreamFirstContentTimeoutMs, 30000);
  assert.equal(defaults.limits.upstreamIdleTimeoutMs, 15000);
  assert.equal(defaults.limits.maxConcurrentTurns, 1);

  const custom = loadConfig({
    OLLAMA_THINK: 'true',
    OLLAMA_NUM_PREDICT: '64',
    OLLAMA_NUM_CTX: '2048',
  });
  assert.equal(custom.ollamaThink, true);
  assert.equal(custom.ollamaNumPredict, 64);
  assert.equal(custom.ollamaNumCtx, 2048);

  for (const badThink of ['1', '0', 'yes', 'TRUE', 'False', 'maybe']) {
    assert.throws(
      () => loadConfig({ OLLAMA_THINK: badThink }),
      (err) => err.code === 'invalid_config',
      `Expected invalid_config for OLLAMA_THINK="${badThink}"`,
    );
  }
  for (const badPredict of ['0', '-1', '513', '1.5', 'abc']) {
    assert.throws(
      () => loadConfig({ OLLAMA_NUM_PREDICT: badPredict }),
      (err) => err.code === 'invalid_config',
      `Expected invalid_config for OLLAMA_NUM_PREDICT="${badPredict}"`,
    );
  }
  for (const badCtx of ['511', '8193', '0', '-100', 'abc']) {
    assert.throws(
      () => loadConfig({ OLLAMA_NUM_CTX: badCtx }),
      (err) => err.code === 'invalid_config',
      `Expected invalid_config for OLLAMA_NUM_CTX="${badCtx}"`,
    );
  }
});

test('Ollama adapter sends exact default think/options payload and captures full success telemetry without thinking text', async (t) => {
  let receivedBody = null;
  const secretThinking = 'PRIVATE_CHAIN_OF_THOUGHT_DO_NOT_LEAK';

  const upstream = await listenLocalServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      receivedBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.write(`${JSON.stringify({
        model: 'qwen35-test-returned',
        message: { role: 'assistant', thinking: secretThinking },
        done: false,
      })}\n`);
      res.write(`${JSON.stringify({
        model: 'qwen35-test-returned',
        message: { role: 'assistant', content: 'Blue' },
        done: true,
        done_reason: 'stop',
        prompt_eval_count: 23,
        eval_count: 5,
        total_duration: 150000000,
        load_duration: 10000000,
        prompt_eval_duration: 40000000,
        eval_duration: 100000000,
      })}\n`);
      res.end();
    });
  });
  t.after(() => upstream.close());

  const provider = createOllamaProvider({
    baseUrl: upstream.url,
    model: 'qwen35-test-requested',
  });

  const deltas = [];
  let telemetry = null;
  await provider.streamChat({
    messages: [{ role: 'user', content: 'Favorite color?' }],
    onDelta: (chunk) => deltas.push(chunk),
    onTelemetry: (snap) => {
      telemetry = snap;
    },
  });

  assert.equal(receivedBody.model, 'qwen35-test-requested');
  assert.equal(receivedBody.stream, true);
  assert.equal(receivedBody.think, false);
  assert.deepEqual(receivedBody.options, {
    num_predict: 128,
    num_ctx: 4096,
  });
  assert.deepEqual(deltas, ['Blue']);

  assert.ok(telemetry);
  assert.equal(telemetry.requested.model, 'qwen35-test-requested');
  assert.equal(telemetry.requested.think, false);
  assert.deepEqual(telemetry.requested.options, {
    num_predict: 128,
    num_ctx: 4096,
  });
  assert.equal(telemetry.returned_model, 'qwen35-test-returned');
  assert.equal(telemetry.counts.thinking_chars, secretThinking.length);
  assert.equal(telemetry.counts.visible_chars, 4);
  assert.ok(telemetry.counts.raw_bytes > 0);
  assert.equal(telemetry.counts.prompt_eval_count, 23);
  assert.equal(telemetry.counts.eval_count, 5);
  assert.deepEqual(telemetry.durations_ns, {
    total: 150000000,
    load: 10000000,
    prompt_eval: 40000000,
    eval: 100000000,
  });
  assert.equal(telemetry.done_reason, 'stop');
  assert.equal(telemetry.outcome, 'completed');
  assert.equal(typeof telemetry.timings_ms.headers, 'number');
  assert.equal(typeof telemetry.timings_ms.first_raw_chunk, 'number');
  assert.equal(typeof telemetry.timings_ms.first_visible, 'number');
  assert.equal(typeof telemetry.timings_ms.total, 'number');
  assert.equal(JSON.stringify(telemetry).includes(secretThinking), false);
});

test('raw thinking chunks cannot indefinitely postpone first-visible timeout and thinking text is never leaked', async (t) => {
  let interval = null;
  let socketClosed = false;
  let resolveClosed;
  const closedPromise = new Promise((resolve) => {
    resolveClosed = resolve;
  });

  const secretThinking = 'HIDDEN_THINKING_CHUNK_XYZ';
  const upstream = await listenLocalServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    interval = setInterval(() => {
      if (!res.destroyed && !res.writableEnded) {
        res.write(`${JSON.stringify({
          model: 'qwen35-test',
          message: { role: 'assistant', thinking: secretThinking },
          done: false,
        })}\n`);
      }
    }, 15);
    req.on('close', () => {
      if (interval) {
        clearInterval(interval);
        interval = null;
      }
      socketClosed = true;
      resolveClosed();
    });
  });
  t.after(() => {
    if (interval) {
      clearInterval(interval);
    }
    return upstream.close();
  });

  const provider = createOllamaProvider({
    baseUrl: upstream.url,
    model: 'qwen35-test',
    timeoutMs: 2000,
    headerTimeoutMs: 1000,
    firstContentTimeoutMs: 120,
    idleTimeoutMs: 80,
  });

  let telemetry = null;
  const deltas = [];
  await assert.rejects(
    () => provider.streamChat({
      messages: [{ role: 'user', content: 'Say one word' }],
      onDelta: (c) => deltas.push(c),
      onTelemetry: (snap) => {
        telemetry = snap;
      },
    }),
    (err) => {
      assert.equal(err.code, 'provider_unavailable');
      assert.equal(err.statusCode, 504);
      assert.equal(err.message.includes(secretThinking), false);
      return true;
    },
  );

  await Promise.race([
    closedPromise,
    new Promise((resolve) => setTimeout(resolve, 300)),
  ]);

  assert.deepEqual(deltas, []);
  assert.equal(socketClosed, true);
  assert.ok(telemetry);
  assert.equal(telemetry.outcome, 'timeout_first_visible');
  assert.equal(telemetry.timings_ms.first_visible, null);
  assert.ok(telemetry.counts.thinking_chars >= secretThinking.length);
  assert.ok(telemetry.counts.raw_bytes > 0);
  assert.equal(telemetry.socket.aborted, true);
  assert.equal(telemetry.socket.destroyed, true);
  assert.equal(JSON.stringify(telemetry).includes(secretThinking), false);
});

test('separate header, idle, and total deadlines abort socket and emit accurate outcomes', async (t) => {
  // 1) Header deadline.
  let headerClosed = false;
  const stalledHeaders = await listenLocalServer((req, _res) => {
    req.on('close', () => {
      headerClosed = true;
    });
  });
  t.after(() => stalledHeaders.close());

  let headerTelemetry = null;
  await assert.rejects(
    () => createOllamaProvider({
      baseUrl: stalledHeaders.url,
      model: 'm1',
      timeoutMs: 2000,
      headerTimeoutMs: 60,
      firstContentTimeoutMs: 2000,
      idleTimeoutMs: 2000,
    }).streamChat({
      messages: [{ role: 'user', content: 'headers' }],
      onDelta: () => {},
      onTelemetry: (snap) => {
        headerTelemetry = snap;
      },
    }),
    (err) => err.code === 'provider_unavailable' && err.statusCode === 504,
  );
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(headerClosed, true);
  assert.equal(headerTelemetry.outcome, 'timeout_headers');
  assert.equal(headerTelemetry.timings_ms.headers, null);
  assert.equal(headerTelemetry.socket.aborted, true);
  assert.equal(headerTelemetry.socket.destroyed, true);

  // 2) Idle deadline after first visible chunk.
  let idleClosed = false;
  const stalledBody = await listenLocalServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    res.write(`${JSON.stringify({ message: { content: 'hi' }, done: false })}\n`);
    req.on('close', () => {
      idleClosed = true;
    });
  });
  t.after(() => stalledBody.close());

  let idleTelemetry = null;
  await assert.rejects(
    () => createOllamaProvider({
      baseUrl: stalledBody.url,
      model: 'm2',
      timeoutMs: 2000,
      headerTimeoutMs: 500,
      firstContentTimeoutMs: 500,
      idleTimeoutMs: 70,
    }).streamChat({
      messages: [{ role: 'user', content: 'idle' }],
      onDelta: () => {},
      onTelemetry: (snap) => {
        idleTelemetry = snap;
      },
    }),
    (err) => err.code === 'provider_unavailable' && err.statusCode === 504,
  );
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(idleClosed, true);
  assert.equal(idleTelemetry.outcome, 'timeout_idle');
  assert.equal(typeof idleTelemetry.timings_ms.first_visible, 'number');
  assert.equal(idleTelemetry.socket.aborted, true);
  assert.equal(idleTelemetry.socket.destroyed, true);

  // 3) Total deadline even when visible chunks keep arriving.
  let trickleTimer = null;
  let totalClosed = false;
  const trickleServer = await listenLocalServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    trickleTimer = setInterval(() => {
      if (!res.destroyed && !res.writableEnded) {
        res.write(`${JSON.stringify({ message: { content: 'x' }, done: false })}\n`);
      }
    }, 15);
    req.on('close', () => {
      if (trickleTimer) {
        clearInterval(trickleTimer);
        trickleTimer = null;
      }
      totalClosed = true;
    });
  });
  t.after(() => {
    if (trickleTimer) {
      clearInterval(trickleTimer);
    }
    return trickleServer.close();
  });

  let totalTelemetry = null;
  await assert.rejects(
    () => createOllamaProvider({
      baseUrl: trickleServer.url,
      model: 'm3',
      timeoutMs: 110,
      headerTimeoutMs: 500,
      firstContentTimeoutMs: 500,
      idleTimeoutMs: 200,
    }).streamChat({
      messages: [{ role: 'user', content: 'total' }],
      onDelta: () => {},
      onTelemetry: (snap) => {
        totalTelemetry = snap;
      },
    }),
    (err) => err.code === 'provider_unavailable' && err.statusCode === 504,
  );
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(totalClosed, true);
  assert.equal(totalTelemetry.outcome, 'timeout_total');
  assert.equal(totalTelemetry.socket.aborted, true);
  assert.equal(totalTelemetry.socket.destroyed, true);
});

test('done_reason length returns output_limit_exceeded preserving partial text without committing history', async (t) => {
  const upstream = await listenLocalServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    res.write(`${JSON.stringify({
      model: 'qwen35-test',
      message: { content: 'Partial ' },
      done: false,
    })}\n`);
    res.end(`${JSON.stringify({
      model: 'qwen35-test',
      message: { content: 'reply' },
      done: true,
      done_reason: 'length',
      eval_count: 128,
    })}\n`);
  });
  t.after(() => upstream.close());

  const logs = [];
  const provider = createOllamaProvider({
    baseUrl: upstream.url,
    model: 'qwen35-test',
  });
  const brain = createBrainServer({
    provider,
    onLog: (entry) => logs.push(entry),
  });
  await new Promise((resolve) => brain.server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${brain.server.address().port}`;
  t.after(() => brain.close());

  const session = JSON.parse(
    (await httpRequest(baseUrl, '/v1/sessions', { method: 'POST' })).text,
  );
  await httpRequest(baseUrl, `/v1/sessions/${session.session_id}/turns`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ turn_id: 'len_1', text: 'SUPER_SECRET_PROMPT_TEXT' }),
  });

  const sseRes = await httpRequest(
    baseUrl,
    `/v1/sessions/${session.session_id}/turns/len_1/events`,
  );
  const frames = parseSseFrames(sseRes.text);
  const terminal = frames[frames.length - 1];
  assert.equal(terminal.event, 'turn.error');
  assert.equal(terminal.data.data.code, 'output_limit_exceeded');
  assert.equal(terminal.data.data.partial_length, 'Partial reply'.length);
  assert.equal(terminal.data.data.telemetry.done_reason, 'length');
  assert.equal(terminal.data.data.telemetry.outcome, 'output_limit_exceeded');
  assert.equal(terminal.data.data.telemetry.counts.eval_count, 128);

  const turnSnap = JSON.parse(
    (await httpRequest(baseUrl, `/v1/sessions/${session.session_id}/turns/len_1`)).text,
  );
  assert.equal(turnSnap.status, 'error');
  assert.equal(turnSnap.assistant_text, 'Partial reply');
  assert.equal(turnSnap.committed, false);
  assert.equal(turnSnap.error.code, 'output_limit_exceeded');

  const sessionSnap = JSON.parse(
    (await httpRequest(baseUrl, `/v1/sessions/${session.session_id}`)).text,
  );
  assert.deepEqual(sessionSnap.messages, []);

  assert.equal(logs.length, 1);
  const serializedLog = JSON.stringify(logs[0]);
  assert.equal(logs[0].session_id, session.session_id);
  assert.equal(logs[0].turn_id, 'len_1');
  assert.equal(logs[0].error_code, 'output_limit_exceeded');
  assert.equal(serializedLog.includes('SUPER_SECRET_PROMPT_TEXT'), false);
  assert.equal(serializedLog.includes('127.0.0.1'), false);
  assert.equal(serializedLog.includes('Partial reply'), false);
});

test('maxAssistantChars cap triggers output_limit_exceeded preserving partial text and aborts upstream', async (t) => {
  let upstreamClosed = false;
  const upstream = await listenLocalServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    res.write(`${JSON.stringify({ message: { content: 'abcdef' }, done: false })}\n`);
    const timer = setTimeout(() => {
      if (!res.destroyed && !res.writableEnded) {
        res.write(`${JSON.stringify({ message: { content: 'ghijkl' }, done: false })}\n`);
      }
    }, 50);
    req.on('close', () => {
      clearTimeout(timer);
      upstreamClosed = true;
    });
  });
  t.after(() => upstream.close());

  const brain = await startBrain({
    provider: createOllamaProvider({ baseUrl: upstream.url, model: 'cap-model' }),
    limits: { maxAssistantChars: 5 },
  });
  t.after(() => brain.close());

  const session = JSON.parse(
    (await httpRequest(brain.baseUrl, '/v1/sessions', { method: 'POST' })).text,
  );
  await httpRequest(brain.baseUrl, `/v1/sessions/${session.session_id}/turns`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ turn_id: 'cap_1', text: 'Write long' }),
  });

  await new Promise((resolve) => setTimeout(resolve, 100));

  const turnSnap = JSON.parse(
    (await httpRequest(brain.baseUrl, `/v1/sessions/${session.session_id}/turns/cap_1`)).text,
  );
  assert.equal(turnSnap.status, 'error');
  assert.equal(turnSnap.error.code, 'output_limit_exceeded');
  assert.equal(turnSnap.assistant_text, 'abcde');
  assert.equal(turnSnap.committed, false);
  assert.equal(turnSnap.telemetry.outcome, 'output_limit_exceeded');
  assert.equal(turnSnap.telemetry.socket.aborted, true);
  assert.equal(turnSnap.telemetry.socket.destroyed, true);
  assert.equal(upstreamClosed, true);

  const sessionSnap = JSON.parse(
    (await httpRequest(brain.baseUrl, `/v1/sessions/${session.session_id}`)).text,
  );
  assert.deepEqual(sessionSnap.messages, []);
});

test('empty visible output with done true fails visibly with empty_output and commits no history', async (t) => {
  const secretThinking = 'THINKING_ONLY_NO_VISIBLE_CONTENT';
  const upstream = await listenLocalServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    res.write(`${JSON.stringify({
      model: 'qwen35-test',
      message: { thinking: secretThinking, content: '' },
      done: false,
    })}\n`);
    res.end(`${JSON.stringify({
      model: 'qwen35-test',
      message: { content: '' },
      done: true,
      done_reason: 'stop',
    })}\n`);
  });
  t.after(() => upstream.close());

  const logs = [];
  const brain = await startBrain({
    provider: createOllamaProvider({ baseUrl: upstream.url, model: 'qwen35-test' }),
    onLog: (entry) => logs.push(entry),
  });
  t.after(() => brain.close());

  const session = JSON.parse(
    (await httpRequest(brain.baseUrl, '/v1/sessions', { method: 'POST' })).text,
  );
  await httpRequest(brain.baseUrl, `/v1/sessions/${session.session_id}/turns`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ turn_id: 'empty_1', text: 'Hello' }),
  });

  await new Promise((resolve) => setTimeout(resolve, 40));

  const turnSnap = JSON.parse(
    (await httpRequest(brain.baseUrl, `/v1/sessions/${session.session_id}/turns/empty_1`)).text,
  );
  assert.equal(turnSnap.status, 'error');
  assert.equal(turnSnap.error.code, 'empty_output');
  assert.equal(turnSnap.committed, false);
  assert.equal(turnSnap.telemetry.outcome, 'empty_output');
  assert.equal(turnSnap.telemetry.counts.thinking_chars, secretThinking.length);
  assert.equal(turnSnap.telemetry.counts.visible_chars, 0);
  assert.equal(JSON.stringify(logs).includes(secretThinking), false);

  const sessionSnap = JSON.parse(
    (await httpRequest(brain.baseUrl, `/v1/sessions/${session.session_id}`)).text,
  );
  assert.deepEqual(sessionSnap.messages, []);
});

test('late data after AbortController abort is ignored and telemetry freezes counts', async (t) => {
  const upstream = await listenLocalServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    res.write(`${JSON.stringify({ message: { content: 'first' }, done: false })}\n`);
    const timer = setTimeout(() => {
      if (!res.destroyed && !res.writableEnded) {
        res.write(`${JSON.stringify({ message: { content: 'LATE' }, done: false })}\n`);
      }
    }, 30);
    res.on('close', () => clearTimeout(timer));
  });
  t.after(() => upstream.close());

  const ac = new AbortController();
  const deltas = [];
  let telemetry = null;
  await assert.rejects(
    () => createOllamaProvider({
      baseUrl: upstream.url,
      model: 'late-test',
    }).streamChat({
      messages: [{ role: 'user', content: 'abort' }],
      signal: ac.signal,
      onDelta: (c) => {
        deltas.push(c);
        ac.abort();
      },
      onTelemetry: (snap) => {
        telemetry = snap;
      },
    }),
    (err) => err.code === 'turn_cancelled' || err.code === 'provider_unavailable',
  );

  const bytesAtAbort = telemetry.counts.raw_bytes;
  await new Promise((resolve) => setTimeout(resolve, 60));

  assert.deepEqual(deltas, ['first']);
  assert.equal(telemetry.counts.raw_bytes, bytesAtAbort);
  assert.equal(telemetry.socket.aborted, true);
  assert.equal(telemetry.socket.destroyed, true);
});

test('selectRequestContext bounds to last complete pairs within 16 messages and 4000 chars including current input', () => {
  // 8 committed pairs (16 messages) + current = 17 > 16 -> drops oldest pair -> 7 pairs + current = 15 messages.
  const eightPairs = [];
  for (let i = 1; i <= 8; i += 1) {
    eightPairs.push(
      { role: 'user', text: `u${i}` },
      { role: 'assistant', text: `a${i}` },
    );
  }
  const byCount = selectRequestContext(eightPairs, 'current9', {
    maxContextMessages: DEFAULT_LIMITS.maxContextMessages,
    maxContextChars: DEFAULT_LIMITS.maxContextChars,
  });
  assert.equal(byCount.messages.length, 15);
  assert.equal(byCount.messages[0].content, 'u2');
  assert.equal(byCount.messages[13].content, 'a8');
  assert.equal(byCount.messages[14].content, 'current9');
  assert.equal(byCount.truncated, true);
  assert.equal(byCount.droppedMessages, 2);

  // 7 committed pairs + current = 15 <= 16 -> no truncation.
  const sevenPairs = eightPairs.slice(2);
  const fits = selectRequestContext(sevenPairs, 'current8', {
    maxContextMessages: 16,
    maxContextChars: 4000,
  });
  assert.equal(fits.messages.length, 15);
  assert.equal(fits.truncated, false);
  assert.equal(fits.droppedMessages, 0);

  // Character cap drops newest non-fitting pair and stops (never skips middle pairs).
  const charHistory = [
    { role: 'user', text: 'tiny' },
    { role: 'assistant', text: 'ok' },
    { role: 'user', text: 'a'.repeat(2000) },
    { role: 'assistant', text: 'b'.repeat(1950) },
  ];
  const byChars = selectRequestContext(charHistory, 'c'.repeat(100), {
    maxContextMessages: 16,
    maxContextChars: 4000,
  });
  assert.equal(byChars.messages.length, 1);
  assert.equal(byChars.messages[0].content, 'c'.repeat(100));
  assert.equal(byChars.charCount, 100);
  assert.equal(byChars.truncated, true);
  assert.equal(byChars.droppedMessages, 4);

  // Direct current input over maxContextChars throws rather than silently overcapping.
  assert.throws(
    () => selectRequestContext([], 'z'.repeat(101), {
      maxContextMessages: 16,
      maxContextChars: 100,
    }),
    (err) => err.code === 'history_limit_exceeded',
  );
});

test('Ollama adapter rejects over-cap messages directly instead of sending silently overcap payload', async () => {
  const provider = createOllamaProvider({
    baseUrl: 'http://127.0.0.1:1',
    model: 'unused-model',
    maxContextMessages: 2,
    maxContextChars: 10,
  });

  await assert.rejects(
    () => provider.streamChat({
      messages: [
        { role: 'user', content: '1' },
        { role: 'assistant', content: '2' },
        { role: 'user', content: '3' },
      ],
      onDelta: () => {},
    }),
    (err) => err.code === 'history_limit_exceeded',
  );

  await assert.rejects(
    () => provider.streamChat({
      messages: [{ role: 'user', content: '12345678901' }],
      onDelta: () => {},
    }),
    (err) => err.code === 'history_limit_exceeded',
  );
});

test('unconfigured server emits sanitized auth_not_configured telemetry without prompt text', async (t) => {
  const logs = [];
  const brain = await startBrain({
    provider: createUnconfiguredProvider(),
    onLog: (entry) => logs.push(entry),
  });
  t.after(() => brain.close());

  const session = JSON.parse(
    (await httpRequest(brain.baseUrl, '/v1/sessions', { method: 'POST' })).text,
  );
  const turnRes = await httpRequest(
    brain.baseUrl,
    `/v1/sessions/${session.session_id}/turns`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ turn_id: 'unconf_1', text: 'DO_NOT_LOG_MY_PROMPT' }),
    },
  );
  assert.equal(turnRes.status, 202);
  const turn = JSON.parse(turnRes.text);
  assert.equal(turn.error.code, 'auth_not_configured');
  assert.equal(turn.telemetry.outcome, 'auth_not_configured');
  assert.equal(turn.context_truncated, false);
  assert.equal(turn.context_message_count, 1);

  assert.equal(logs.length, 1);
  assert.equal(logs[0].session_id, session.session_id);
  assert.equal(logs[0].turn_id, 'unconf_1');
  assert.equal(logs[0].telemetry.outcome, 'auth_not_configured');
  assert.equal(JSON.stringify(logs[0]).includes('DO_NOT_LOG_MY_PROMPT'), false);
});

test('end-to-end round 9 bounds upstream context to 7 complete pairs plus current input with truncation flags and telemetry', async (t) => {
  const seenRequests = [];
  const upstream = await listenLocalServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seenRequests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.end(`${JSON.stringify({
        model: 'qwen35-test',
        message: { content: 'Blue' },
        done: true,
        done_reason: 'stop',
      })}\n`);
    });
  });
  t.after(() => upstream.close());

  const logs = [];
  const brain = await startBrain({
    provider: createOllamaProvider({ baseUrl: upstream.url, model: 'qwen35-test' }),
    onLog: (entry) => logs.push(entry),
  });
  t.after(() => brain.close());

  const session = JSON.parse(
    (await httpRequest(brain.baseUrl, '/v1/sessions', { method: 'POST' })).text,
  );

  for (let round = 1; round <= 9; round += 1) {
    const turnId = `round_${round}`;
    await httpRequest(brain.baseUrl, `/v1/sessions/${session.session_id}/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ turn_id: turnId, text: `PROMPT_ROUND_${round}` }),
    });
    const sse = await httpRequest(
      brain.baseUrl,
      `/v1/sessions/${session.session_id}/turns/${turnId}/events`,
    );
    const frames = parseSseFrames(sse.text);
    const terminal = frames[frames.length - 1];
    assert.equal(terminal.event, 'turn.completed');
  }

  assert.equal(seenRequests.length, 9);
  const round8Body = seenRequests[7];
  const round9Body = seenRequests[8];
  assert.equal(round8Body.messages.length, 15);
  assert.equal(round8Body.messages[0].content, 'PROMPT_ROUND_1');
  assert.equal(round9Body.messages.length, 15);
  assert.equal(round9Body.messages[0].content, 'PROMPT_ROUND_2');
  assert.equal(round9Body.messages[14].content, 'PROMPT_ROUND_9');
  assert.equal(round9Body.think, false);
  assert.deepEqual(round9Body.options, { num_predict: 128, num_ctx: 4096 });

  const round8Snap = JSON.parse(
    (await httpRequest(brain.baseUrl, `/v1/sessions/${session.session_id}/turns/round_8`)).text,
  );
  assert.equal(round8Snap.context_truncated, false);
  assert.equal(round8Snap.context_dropped_messages, 0);

  const round9Snap = JSON.parse(
    (await httpRequest(brain.baseUrl, `/v1/sessions/${session.session_id}/turns/round_9`)).text,
  );
  assert.equal(round9Snap.context_truncated, true);
  assert.equal(round9Snap.context_dropped_messages, 2);
  assert.equal(round9Snap.context_message_count, 15);
  assert.equal(round9Snap.telemetry.context.truncated, true);
  assert.equal(round9Snap.telemetry.context.dropped_messages, 2);
  assert.equal(round9Snap.telemetry.context.message_count, 15);

  assert.equal(logs.length, 9);
  assert.equal(JSON.stringify(logs).includes('PROMPT_ROUND_'), false);
  assert.equal(JSON.stringify(logs).includes('127.0.0.1'), false);
});
