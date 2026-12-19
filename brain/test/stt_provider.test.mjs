import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';

import { loadConfig } from '../src/config.mjs';
import { createBrainServer } from '../src/http_server.mjs';
import { createUnconfiguredProvider } from '../src/ollama_provider.mjs';
import {
  createOpenAiSttProvider,
  createUnconfiguredSttProvider,
} from '../src/stt_provider.mjs';

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

test('loadConfig keeps STT unconfigured by default and enforces TLS for remote STT_BASE_URL', () => {
  const cfg = loadConfig({});
  assert.equal(cfg.sttConfigured, false);
  assert.equal(cfg.sttBaseUrl, null);
  assert.equal(cfg.limits.upstreamHeaderTimeoutMs, 25000);

  assert.throws(
    () => loadConfig({ STT_BASE_URL: 'http://192.168.0.181:8765' }),
    (err) => err.code === 'invalid_config',
  );

  const localCfg = loadConfig({ STT_BASE_URL: 'http://127.0.0.1:8765', STT_LANGUAGE: 'zh,en' });
  assert.equal(localCfg.sttConfigured, true);
  assert.equal(localCfg.sttBaseUrl, 'http://127.0.0.1:8765');
  assert.equal(localCfg.sttLanguage, 'zh,en');
});

test('POST /v1/stt/transcriptions fails closed when STT is unconfigured', async () => {
  const brain = createBrainServer({
    provider: createUnconfiguredProvider(),
    sttProvider: createUnconfiguredSttProvider(),
  });
  const baseUrl = await listen(brain.server);
  try {
    const healthRes = await fetch(`${baseUrl}/healthz`);
    const health = await healthRes.json();
    assert.equal(health.stt_configured, false);

    const res = await fetch(`${baseUrl}/v1/stt/transcriptions`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: Buffer.from('RIFFFAKEWAV'),
    });
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.error.code, 'stt_not_configured');
  } finally {
    await brain.close();
  }
});

test('STT proxy forwards multipart audio with Bearer auth, enforces bounds, and sanitizes errors', async () => {
  let receivedAuth = null;
  let receivedContentType = null;
  let receivedBody = '';
  let mode = 'ok';

  const mockStt = http.createServer(async (req, res) => {
    receivedAuth = req.headers.authorization || null;
    receivedContentType = req.headers['content-type'] || '';
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    receivedBody = Buffer.concat(chunks).toString('utf8');

    if (mode === 'ok') {
      assert.equal(req.url, '/v1/audio/transcriptions');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ text: '  hello world  ', language: 'en' }));
      return;
    }
    if (mode === 'bad_auth') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'secret_key_leaked_123' }));
      return;
    }
    if (mode === 'slow') {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ text: 'late' }));
        }
      }, 200);
    }
  });

  const sttBaseUrl = await listen(mockStt);
  const brain = createBrainServer({
    provider: createUnconfiguredProvider(),
    sttProvider: createOpenAiSttProvider({
      baseUrl: sttBaseUrl,
      apiKey: 'test-stt-secret',
      defaultLanguage: 'zh,en',
      timeoutMs: 80,
      maxAudioBytes: 64,
    }),
    limits: { maxAudioBytes: 64, sttTimeoutMs: 80 },
  });
  const brainUrl = await listen(brain.server);

  try {
    const okRes = await fetch(`${brainUrl}/v1/stt/transcriptions?language=en`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav; codecs=pcm' },
      body: Buffer.from('RIFF_TEST_AUDIO'),
    });
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.equal(okJson.text, 'hello world');
    assert.equal(okJson.language, 'en');
    assert.equal(typeof okJson.duration_ms, 'number');
    assert.equal(receivedAuth, 'Bearer test-stt-secret');
    assert.match(receivedContentType, /^multipart\/form-data; boundary=/);
    assert.match(receivedBody, /name="language"\r\n\r\nen\r\n/);
    assert.match(receivedBody, /RIFF_TEST_AUDIO/);

    // Unsupported media type
    const badTypeRes = await fetch(`${brainUrl}/v1/stt/transcriptions`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'not audio',
    });
    assert.equal(badTypeRes.status, 415);

    // Oversize audio
    const bigRes = await fetch(`${brainUrl}/v1/stt/transcriptions`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: Buffer.alloc(128, 1),
    });
    assert.equal(bigRes.status, 413);

    // Upstream auth error must not leak raw body or key
    mode = 'bad_auth';
    const authRes = await fetch(`${brainUrl}/v1/stt/transcriptions`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: Buffer.from('RIFF'),
    });
    assert.equal(authRes.status, 502);
    const authText = await authRes.text();
    assert.equal(authText.includes('secret_key_leaked_123'), false);
    assert.equal(authText.includes('test-stt-secret'), false);

    // Upstream timeout
    mode = 'slow';
    const timeoutRes = await fetch(`${brainUrl}/v1/stt/transcriptions`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: Buffer.from('RIFF'),
    });
    assert.equal(timeoutRes.status, 504);
    const timeoutJson = await timeoutRes.json();
    assert.equal(timeoutJson.error.code, 'stt_timeout');
  } finally {
    await brain.close();
    await closeServer(mockStt);
  }
});

test('STT provider rejects pre-aborted signal with turn_cancelled (no ReferenceError)', async () => {
  const provider = createOpenAiSttProvider({
    baseUrl: 'http://127.0.0.1:9',
    timeoutMs: 500,
    maxAudioBytes: 64,
  });
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    () => provider.transcribe({
      audioBuffer: Buffer.from('RIFF'),
      contentType: 'audio/wav',
      signal: controller.signal,
    }),
    (err) => err.code === 'turn_cancelled' && err.statusCode === 499,
  );
});

test('HTTP STT route cancels cleanly when client aborts before upload completes', async () => {
  let providerCalls = 0;
  const brain = createBrainServer({
    provider: createUnconfiguredProvider(),
    sttProvider: {
      name: 'spy-stt',
      configured: true,
      async transcribe() {
        providerCalls += 1;
        return { text: 'should not run', language: 'en', duration_ms: 0 };
      },
    },
  });
  const baseUrl = await listen(brain.server);
  try {
    const parsed = new URL(baseUrl);
    await new Promise((resolve) => {
      const req = http.request({
        hostname: parsed.hostname,
        port: parsed.port,
        path: '/v1/stt/transcriptions',
        method: 'POST',
        headers: {
          'Content-Type': 'audio/wav',
          'Content-Length': '100',
        },
      });
      req.on('error', () => resolve());
      req.write(Buffer.from('RIFF'));
      setTimeout(() => {
        req.destroy();
        setTimeout(resolve, 40);
      }, 20);
    });
    assert.equal(providerCalls, 0);
  } finally {
    await brain.close();
  }
});
