import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

import {
  DEFAULT_HOST,
  DEFAULT_PORT,
  loadConfig,
  parseProviderBaseUrl,
} from '../src/config.mjs';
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

test('loadConfig defaults to loopback 127.0.0.1:8080 with unconfigured provider', () => {
  const config = loadConfig({});
  assert.equal(config.host, DEFAULT_HOST);
  assert.equal(config.port, DEFAULT_PORT);
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.port, 8080);
  assert.equal(config.providerConfigured, false);
  assert.equal(config.ollamaBaseUrl, null);
  assert.equal(config.ollamaModel, null);
});

test('loadConfig requires both OLLAMA_BASE_URL and OLLAMA_MODEL', () => {
  const onlyUrl = loadConfig({ OLLAMA_BASE_URL: 'http://127.0.0.1:11434' });
  assert.equal(onlyUrl.providerConfigured, false);

  const onlyModel = loadConfig({ OLLAMA_MODEL: 'example-model' });
  assert.equal(onlyModel.providerConfigured, false);

  const both = loadConfig({
    OLLAMA_BASE_URL: 'http://127.0.0.1:11434/',
    OLLAMA_MODEL: 'example-model',
  });
  assert.equal(both.providerConfigured, true);
  assert.equal(both.ollamaBaseUrl, 'http://127.0.0.1:11434');
  assert.equal(both.ollamaModel, 'example-model');
});

test('parseProviderBaseUrl enforces TLS for remote hosts and allows loopback HTTP', () => {
  assert.equal(
    parseProviderBaseUrl('http://localhost:11434/'),
    'http://localhost:11434',
  );
  assert.equal(
    parseProviderBaseUrl('http://127.0.0.1:11434/sub/'),
    'http://127.0.0.1:11434/sub',
  );
  assert.equal(
    parseProviderBaseUrl('http://[::1]:11434'),
    'http://[::1]:11434',
  );
  assert.equal(
    parseProviderBaseUrl('https://ollama.example.invalid/api/'),
    'https://ollama.example.invalid/api',
  );

  assert.throws(
    () => parseProviderBaseUrl('http://ollama.example.invalid:11434'),
    (err) => err.code === 'invalid_config',
  );
  assert.throws(
    () => parseProviderBaseUrl('http://0.0.0.0:11434'),
    (err) => err.code === 'invalid_config',
  );
  assert.throws(
    () => parseProviderBaseUrl('https://user:pass@ollama.example.invalid'),
    (err) => err.code === 'invalid_config',
  );
  assert.throws(
    () => parseProviderBaseUrl('https://ollama.example.invalid?token=abc'),
    (err) => err.code === 'invalid_config',
  );
  assert.throws(
    () => parseProviderBaseUrl('file:///etc/passwd'),
    (err) => err.code === 'invalid_config',
  );
});

test('unconfigured provider explicitly throws auth_not_configured', async () => {
  const provider = createUnconfiguredProvider();
  assert.equal(provider.configured, false);
  await assert.rejects(
    () => provider.streamChat({ messages: [], onDelta: () => {} }),
    (err) => err.code === 'auth_not_configured' && err.retryable === false,
  );
});

test('Ollama adapter streams split UTF-8 NDJSON chunks and posts /api/chat', async (t) => {
  let receivedPath = null;
  let receivedBody = null;

  const upstream = await listenLocalServer((req, res) => {
    receivedPath = req.url;
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      receivedBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });

      // Split a multi-byte UTF-8 character across chunk boundaries.
      const line1 = Buffer.from(
        `${JSON.stringify({ message: { content: 'He' }, done: false })}\n`,
        'utf8',
      );
      const emojiLine = Buffer.from(
        `${JSON.stringify({ message: { content: 'llo \u2603' }, done: false })}\r\n`,
        'utf8',
      );
      const splitPoint = emojiLine.indexOf(Buffer.from('\u2603', 'utf8')) + 1;
      const doneLine = Buffer.from(
        JSON.stringify({ message: { content: '!' }, done: true }),
        'utf8',
      );

      res.write(line1.subarray(0, 7));
      setTimeout(() => {
        res.write(line1.subarray(7));
        res.write(emojiLine.subarray(0, splitPoint));
      }, 10);
      setTimeout(() => {
        res.write(emojiLine.subarray(splitPoint));
        res.end(doneLine);
      }, 20);
    });
  });
  t.after(() => upstream.close());

  const provider = createOllamaProvider({
    baseUrl: upstream.url,
    model: 'mock-test-model',
    timeoutMs: 2000,
    idleTimeoutMs: 2000,
  });

  const deltas = [];
  await provider.streamChat({
    messages: [
      { role: 'user', content: 'Hi' },
      { role: 'assistant', content: 'Hello' },
      { role: 'user', content: 'Again' },
    ],
    onDelta: (text) => deltas.push(text),
  });

  assert.equal(receivedPath, '/api/chat');
  assert.equal(receivedBody.model, 'mock-test-model');
  assert.equal(receivedBody.stream, true);
  assert.equal(receivedBody.messages.length, 3);
  assert.equal(deltas.join(''), 'Hello \u2603!');
});

test('Ollama adapter aborts stalled headers via deadline timer', async (t) => {
  const upstream = await listenLocalServer((_req, _res) => {
    // Intentionally never send response headers.
  });
  t.after(() => upstream.close());

  const provider = createOllamaProvider({
    baseUrl: upstream.url,
    model: 'mock-test-model',
    timeoutMs: 80,
    idleTimeoutMs: 500,
  });

  await assert.rejects(
    () => provider.streamChat({
      messages: [{ role: 'user', content: 'stall headers' }],
      onDelta: () => {},
    }),
    (err) => err.code === 'provider_unavailable' && err.statusCode === 504,
  );
});

test('Ollama adapter aborts stalled body via idle timer', async (t) => {
  const upstream = await listenLocalServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    res.write(`${JSON.stringify({ message: { content: 'start' }, done: false })}\n`);
    // Intentionally stall before sending done: true.
  });
  t.after(() => upstream.close());

  const provider = createOllamaProvider({
    baseUrl: upstream.url,
    model: 'mock-test-model',
    timeoutMs: 2000,
    idleTimeoutMs: 80,
  });

  const deltas = [];
  await assert.rejects(
    () => provider.streamChat({
      messages: [{ role: 'user', content: 'stall body' }],
      onDelta: (text) => deltas.push(text),
    }),
    (err) => err.code === 'provider_unavailable' && err.statusCode === 504,
  );
  assert.deepEqual(deltas, ['start']);
});

test('Ollama adapter cancels upstream socket immediately via AbortController', async (t) => {
  let upstreamClosed = false;
  let resolveClosed;
  const closedPromise = new Promise((resolve) => {
    resolveClosed = resolve;
  });

  const upstream = await listenLocalServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    res.write(`${JSON.stringify({ message: { content: 'chunk1' }, done: false })}\n`);
    req.on('close', () => {
      upstreamClosed = true;
      resolveClosed();
    });
  });
  t.after(() => upstream.close());

  const provider = createOllamaProvider({
    baseUrl: upstream.url,
    model: 'mock-test-model',
    timeoutMs: 5000,
    idleTimeoutMs: 5000,
  });

  const ac = new AbortController();
  await assert.rejects(
    () => provider.streamChat({
      messages: [{ role: 'user', content: 'cancel me' }],
      signal: ac.signal,
      onDelta: () => ac.abort(),
    }),
    (err) => err.code === 'turn_cancelled' || err.code === 'provider_unavailable',
  );

  await Promise.race([
    closedPromise,
    new Promise((resolve) => setTimeout(resolve, 500)),
  ]);
  assert.equal(upstreamClosed, true);
});

test('Ollama adapter sanitizes upstream error payloads and incomplete EOF', async (t) => {
  const upstreamError = await listenLocalServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    res.end(`${JSON.stringify({ error: 'secret_internal_token_leak' })}\n`);
  });
  t.after(() => upstreamError.close());

  const providerErr = createOllamaProvider({
    baseUrl: upstreamError.url,
    model: 'mock-test-model',
  });

  await assert.rejects(
    () => providerErr.streamChat({
      messages: [{ role: 'user', content: 'err' }],
      onDelta: () => {},
    }),
    (err) => {
      assert.equal(err.code, 'provider_unavailable');
      assert.equal(err.message.includes('secret_internal_token_leak'), false);
      assert.equal(err.message.includes('127.0.0.1'), false);
      return true;
    },
  );

  const upstreamTruncated = await listenLocalServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    res.end(`${JSON.stringify({ message: { content: 'partial' }, done: false })}\n`);
  });
  t.after(() => upstreamTruncated.close());

  const providerTruncated = createOllamaProvider({
    baseUrl: upstreamTruncated.url,
    model: 'mock-test-model',
  });

  await assert.rejects(
    () => providerTruncated.streamChat({
      messages: [{ role: 'user', content: 'eof' }],
      onDelta: () => {},
    }),
    (err) => err.code === 'provider_unavailable',
  );
});

test('loadConfig caps MAX_CONCURRENT_TURNS to safe range with default 1', () => {
  const defaults = loadConfig({});
  assert.equal(defaults.limits.maxConcurrentTurns, 1);

  const custom = loadConfig({ MAX_CONCURRENT_TURNS: '4' });
  assert.equal(custom.limits.maxConcurrentTurns, 4);

  for (const invalid of ['0', '-1', '5', '1.5', 'abc']) {
    assert.throws(
      () => loadConfig({ MAX_CONCURRENT_TURNS: invalid }),
      (err) => err.code === 'invalid_config',
      `Expected invalid_config for MAX_CONCURRENT_TURNS="${invalid}"`,
    );
  }
});

test('Ollama adapter rejects malformed NDJSON without leaking raw content', async (t) => {
  const upstream = await listenLocalServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    res.end('not-json-sensitive-detail\n');
  });
  t.after(() => upstream.close());

  const provider = createOllamaProvider({
    baseUrl: upstream.url,
    model: 'mock-test-model',
  });

  await assert.rejects(
    () => provider.streamChat({
      messages: [{ role: 'user', content: 'bad json' }],
      onDelta: () => {},
    }),
    (err) => {
      assert.equal(err.code, 'provider_unavailable');
      assert.equal(err.message.includes('sensitive-detail'), false);
      return true;
    },
  );
});
