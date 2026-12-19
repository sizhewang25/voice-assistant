import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

import { createBrainServer } from '../src/http_server.mjs';
import { createUnconfiguredProvider } from '../src/ollama_provider.mjs';

/**
 * NOTE: Deterministic providers are strictly injected inside tests to exercise
 * protocol framing, idempotency, replay, cancellation, and recovery. They are
 * never part of the production server entrypoint.
 */
function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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
  const rawBlocks = text.split('\n\n');
  for (const block of rawBlocks) {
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

function openSse(baseUrl, path, headers = {}) {
  const url = new URL(path, baseUrl);
  let req;
  const events = [];
  const waiters = [];
  let ended = false;
  let statusCode = null;
  let bodyText = '';

  const ready = new Promise((resolve, reject) => {
    req = http.request(url, { method: 'GET', headers }, (res) => {
      statusCode = res.statusCode;
      if (statusCode !== 200) {
        const errChunks = [];
        res.on('data', (c) => errChunks.push(c));
        res.on('end', () => {
          bodyText = Buffer.concat(errChunks).toString('utf8');
          ended = true;
          resolve({ statusCode, bodyText });
        });
        return;
      }

      let buffer = '';
      res.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        let idx = buffer.indexOf('\n\n');
        while (idx !== -1) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const parsed = parseSseFrames(`${block}\n\n`);
          for (const frame of parsed) {
            events.push(frame);
            while (waiters.length > 0) {
              const waiter = waiters.shift();
              waiter();
            }
          }
          idx = buffer.indexOf('\n\n');
        }
      });
      res.on('end', () => {
        ended = true;
        while (waiters.length > 0) {
          waiters.shift()();
        }
      });
      resolve({ statusCode, bodyText: '' });
    });
    req.on('error', (err) => {
      if (!ended) {
        reject(err);
      }
    });
    req.end();
  });

  return {
    ready,
    events,
    isEnded: () => ended,
    getStatus: () => statusCode,
    getBody: () => bodyText,
    abort() {
      ended = true;
      req.destroy();
    },
    async waitForCount(count, timeoutMs = 1000) {
      const deadline = Date.now() + timeoutMs;
      while (events.length < count && !ended) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(`Timed out waiting for ${count} SSE events (got ${events.length})`);
        }
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, remaining);
          waiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    },
    async waitForEnd(timeoutMs = 1000) {
      const deadline = Date.now() + timeoutMs;
      while (!ended) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error('Timed out waiting for SSE stream to terminate');
        }
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, remaining);
          waiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    },
  };
}

test('unconfigured server returns explicit auth_not_configured without fabricating output', async (t) => {
  const brain = await startBrain({ provider: createUnconfiguredProvider() });
  t.after(() => brain.close());

  const health = await httpRequest(brain.baseUrl, '/healthz');
  assert.equal(health.status, 200);
  const healthJson = JSON.parse(health.text);
  assert.equal(healthJson.provider_configured, false);

  const sessionRes = await httpRequest(brain.baseUrl, '/v1/sessions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(sessionRes.status, 201);
  const session = JSON.parse(sessionRes.text);
  assert.match(session.session_id, /^sess_[A-Za-z0-9_-]{20,}$/);
  assert.equal(session.provider_configured, false);

  const turnRes = await httpRequest(
    brain.baseUrl,
    `/v1/sessions/${session.session_id}/turns`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ turn_id: 'turn_1', text: 'Hello' }),
    },
  );
  assert.equal(turnRes.status, 202);
  const turn = JSON.parse(turnRes.text);
  assert.equal(turn.status, 'error');
  assert.equal(turn.error.code, 'auth_not_configured');
  assert.equal(turn.committed, false);

  const sseRes = await httpRequest(
    brain.baseUrl,
    `/v1/sessions/${session.session_id}/turns/turn_1/events`,
  );
  assert.equal(sseRes.status, 200);
  const frames = parseSseFrames(sseRes.text);
  assert.deepEqual(
    frames.map((f) => f.event),
    ['turn.started', 'turn.error'],
  );
  assert.equal(frames[1].data.data.code, 'auth_not_configured');

  const snapRes = await httpRequest(
    brain.baseUrl,
    `/v1/sessions/${session.session_id}`,
  );
  const snap = JSON.parse(snapRes.text);
  assert.deepEqual(snap.messages, []);
});

test('turn_id idempotency never calls provider twice and conflicts with 409 on different body', async (t) => {
  let providerCalls = 0;
  const testProvider = {
    name: 'injected-test-provider',
    configured: true,
    async streamChat({ onDelta }) {
      providerCalls += 1;
      onDelta('test-');
      onDelta('ok');
    },
  };

  const brain = await startBrain({ provider: testProvider });
  t.after(() => brain.close());

  const session = JSON.parse(
    (await httpRequest(brain.baseUrl, '/v1/sessions', { method: 'POST' })).text,
  );

  const first = await httpRequest(
    brain.baseUrl,
    `/v1/sessions/${session.session_id}/turns`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ turn_id: 'idem_1', text: 'First prompt' }),
    },
  );
  assert.equal(first.status, 202);
  assert.equal(JSON.parse(first.text).duplicate, false);

  // Wait for completion via SSE.
  const stream = openSse(
    brain.baseUrl,
    `/v1/sessions/${session.session_id}/turns/idem_1/events`,
  );
  await stream.ready;
  await stream.waitForEnd();
  assert.deepEqual(
    stream.events.map((e) => e.event),
    ['turn.started', 'message.delta', 'message.delta', 'turn.completed'],
  );

  const duplicate = await httpRequest(
    brain.baseUrl,
    `/v1/sessions/${session.session_id}/turns`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ turn_id: 'idem_1', text: 'First prompt' }),
    },
  );
  assert.equal(duplicate.status, 200);
  assert.equal(JSON.parse(duplicate.text).duplicate, true);
  assert.equal(providerCalls, 1);

  const conflict = await httpRequest(
    brain.baseUrl,
    `/v1/sessions/${session.session_id}/turns`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ turn_id: 'idem_1', text: 'Different prompt' }),
    },
  );
  assert.equal(conflict.status, 409);
  assert.equal(JSON.parse(conflict.text).error.code, 'turn_conflict');
  assert.equal(providerCalls, 1);

  // Immutable committed history check.
  const snap = brain.store.getSessionSnapshot(session.session_id);
  assert.equal(snap.messages.length, 2);
  assert.equal(Object.isFrozen(snap.messages), true);
  assert.equal(Object.isFrozen(snap.messages[0]), true);
  assert.equal(Object.isFrozen(snap.messages[1]), true);
  assert.equal(snap.messages[0].role, 'user');
  assert.equal(snap.messages[1].role, 'assistant');
  assert.equal(snap.messages[1].text, 'test-ok');
});

test('event_id is session-global monotonic across turns and SSE disconnects do not cancel upstream', async (t) => {
  const gate = createDeferred();
  const testProvider = {
    name: 'injected-test-provider',
    configured: true,
    async streamChat({ messages, onDelta }) {
      const prompt = messages[messages.length - 1].content;
      if (prompt === 'turn1') {
        onDelta('one');
        return;
      }
      onDelta('alpha');
      await gate.promise;
      onDelta('beta');
    },
  };

  const brain = await startBrain({ provider: testProvider });
  t.after(() => brain.close());

  const session = JSON.parse(
    (await httpRequest(brain.baseUrl, '/v1/sessions', { method: 'POST' })).text,
  );

  // Turn 1
  await httpRequest(brain.baseUrl, `/v1/sessions/${session.session_id}/turns`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ turn_id: 't1', text: 'turn1' }),
  });
  const s1 = openSse(
    brain.baseUrl,
    `/v1/sessions/${session.session_id}/turns/t1/events`,
  );
  await s1.ready;
  await s1.waitForEnd();
  assert.deepEqual(
    s1.events.map((e) => e.id),
    [1, 2, 3],
  );

  // Turn 2
  await httpRequest(brain.baseUrl, `/v1/sessions/${session.session_id}/turns`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ turn_id: 't2', text: 'turn2' }),
  });

  // Connect listener, receive started + first delta, then disconnect.
  const firstListener = openSse(
    brain.baseUrl,
    `/v1/sessions/${session.session_id}/turns/t2/events`,
    { 'Last-Event-ID': '3' },
  );
  await firstListener.ready;
  await firstListener.waitForCount(2);
  assert.deepEqual(
    firstListener.events.map((e) => e.id),
    [4, 5],
  );
  const lastSeen = firstListener.events[firstListener.events.length - 1].id;
  firstListener.abort();

  // Upstream must keep running while listener is disconnected.
  gate.resolve();
  await new Promise((resolve) => setTimeout(resolve, 30));

  // Reconnect using Last-Event-ID header and receive only missed events.
  const secondListener = openSse(
    brain.baseUrl,
    `/v1/sessions/${session.session_id}/turns/t2/events`,
    { 'Last-Event-ID': String(lastSeen) },
  );
  await secondListener.ready;
  await secondListener.waitForEnd();
  assert.deepEqual(
    secondListener.events.map((e) => e.id),
    [6, 7],
  );
  assert.deepEqual(
    secondListener.events.map((e) => e.event),
    ['message.delta', 'turn.completed'],
  );
  assert.equal(secondListener.events[0].data.data.text, 'beta');
});

test('strict cursor validation and replay_window_expired with snapshot recovery', async (t) => {
  const testProvider = {
    name: 'injected-test-provider',
    configured: true,
    async streamChat({ onDelta }) {
      onDelta('a');
      onDelta('b');
      onDelta('c');
      onDelta('d');
    },
  };

  const brain = await startBrain({
    provider: testProvider,
    limits: { maxReplayEventsPerTurn: 3 },
  });
  t.after(() => brain.close());

  const session = JSON.parse(
    (await httpRequest(brain.baseUrl, '/v1/sessions', { method: 'POST' })).text,
  );
  await httpRequest(brain.baseUrl, `/v1/sessions/${session.session_id}/turns`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ turn_id: 'rep1', text: 'replay' }),
  });

  // Wait for turn completion (events 1..6 emitted, only 4..6 kept).
  await new Promise((resolve) => setTimeout(resolve, 30));

  for (const badCursor of ['-1', 'abc', '1.5', '', '99']) {
    const badRes = await httpRequest(
      brain.baseUrl,
      `/v1/sessions/${session.session_id}/turns/rep1/events`,
      { headers: { 'Last-Event-ID': badCursor } },
    );
    assert.equal(badRes.status, 400, `Expected 400 for cursor "${badCursor}"`);
    assert.equal(JSON.parse(badRes.text).error.code, 'invalid_request');
  }

  const mismatchRes = await httpRequest(
    brain.baseUrl,
    `/v1/sessions/${session.session_id}/turns/rep1/events?last_event_id=4`,
    { headers: { 'Last-Event-ID': '5' } },
  );
  assert.equal(mismatchRes.status, 400);
  assert.equal(JSON.parse(mismatchRes.text).error.code, 'invalid_request');

  const expiredRes = await httpRequest(
    brain.baseUrl,
    `/v1/sessions/${session.session_id}/turns/rep1/events`,
    { headers: { 'Last-Event-ID': '2' } },
  );
  assert.equal(expiredRes.status, 410);
  const expiredJson = JSON.parse(expiredRes.text);
  assert.equal(expiredJson.error.code, 'replay_window_expired');
  assert.equal(
    expiredJson.snapshot_url,
    `/v1/sessions/${session.session_id}/turns/rep1`,
  );

  const snapshotRes = await httpRequest(brain.baseUrl, expiredJson.snapshot_url);
  assert.equal(snapshotRes.status, 200);
  const snapshot = JSON.parse(snapshotRes.text);
  assert.equal(snapshot.status, 'completed');
  assert.equal(snapshot.assistant_text, 'abcd');
  assert.equal(snapshot.committed, true);
  assert.equal(snapshot.replay_truncated, true);
  assert.equal(snapshot.evicted_through_event_id, 3);

  // Cursor equal to evicted_through_event_id replays remaining tail events.
  const tailRes = await httpRequest(
    brain.baseUrl,
    `/v1/sessions/${session.session_id}/turns/rep1/events`,
    { headers: { 'Last-Event-ID': '3' } },
  );
  assert.equal(tailRes.status, 200);
  const tailFrames = parseSseFrames(tailRes.text);
  assert.deepEqual(
    tailFrames.map((f) => f.id),
    [4, 5, 6],
  );
});

test('cancel aborts upstream, isolates late deltas, is idempotent, and skips history commit', async (t) => {
  const gate = createDeferred();
  let aborted = false;
  let capturedOnDelta = null;

  const testProvider = {
    name: 'injected-test-provider',
    configured: true,
    async streamChat({ signal, onDelta }) {
      capturedOnDelta = onDelta;
      onDelta('partial');
      signal.addEventListener('abort', () => {
        aborted = true;
      }, { once: true });
      await gate.promise;
      onDelta('LATE_CHUNK');
    },
  };

  const brain = await startBrain({ provider: testProvider });
  t.after(() => brain.close());

  const session = JSON.parse(
    (await httpRequest(brain.baseUrl, '/v1/sessions', { method: 'POST' })).text,
  );
  await httpRequest(brain.baseUrl, `/v1/sessions/${session.session_id}/turns`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ turn_id: 'c1', text: 'stop me' }),
  });

  const sse = openSse(
    brain.baseUrl,
    `/v1/sessions/${session.session_id}/turns/c1/events`,
  );
  await sse.ready;
  await sse.waitForCount(2);

  const cancel1 = await httpRequest(
    brain.baseUrl,
    `/v1/sessions/${session.session_id}/turns/c1/cancel`,
    { method: 'POST' },
  );
  assert.equal(cancel1.status, 200);
  assert.equal(JSON.parse(cancel1.text).status, 'cancelled');
  assert.equal(JSON.parse(cancel1.text).cancelled, true);
  assert.equal(aborted, true);

  await sse.waitForEnd();
  assert.deepEqual(
    sse.events.map((e) => e.event),
    ['turn.started', 'message.delta', 'turn.cancelled'],
  );

  // Repeat cancel is idempotent.
  const cancel2 = await httpRequest(
    brain.baseUrl,
    `/v1/sessions/${session.session_id}/turns/c1/cancel`,
    { method: 'POST' },
  );
  assert.equal(cancel2.status, 200);
  assert.equal(JSON.parse(cancel2.text).status, 'cancelled');
  assert.equal(JSON.parse(cancel2.text).cancelled, false);

  // Late chunk emitted after cancel is completely ignored and never committed.
  capturedOnDelta('IGNORED_AFTER_CANCEL');
  gate.resolve();
  await new Promise((resolve) => setTimeout(resolve, 20));

  const sessionSnap = JSON.parse(
    (await httpRequest(brain.baseUrl, `/v1/sessions/${session.session_id}`)).text,
  );
  assert.deepEqual(sessionSnap.messages, []);
  const turnSnap = JSON.parse(
    (await httpRequest(brain.baseUrl, `/v1/sessions/${session.session_id}/turns/c1`)).text,
  );
  assert.equal(turnSnap.status, 'cancelled');
  assert.equal(turnSnap.assistant_text, 'partial');
  assert.equal(turnSnap.committed, false);
});

test('global maxConcurrentTurns defaults to 1, rejects busy sessions with 429 without side effects, and releases slots on completion/error/cancel/expiry', async (t) => {
  let now = 1000;
  let currentGate = createDeferred();
  let shouldFail = false;
  let providerCalls = 0;

  const testProvider = {
    name: 'injected-test-provider',
    configured: true,
    async streamChat({ signal, onDelta }) {
      providerCalls += 1;
      const gate = currentGate;
      const failNow = shouldFail;
      onDelta('start');
      await new Promise((resolve, reject) => {
        const onAbort = () => resolve();
        signal.addEventListener('abort', onAbort, { once: true });
        gate.promise.then(
          () => {
            signal.removeEventListener('abort', onAbort);
            if (failNow) {
              reject(new Error('synthetic_internal_failure'));
            } else {
              resolve();
            }
          },
          (err) => {
            signal.removeEventListener('abort', onAbort);
            reject(err);
          },
        );
      });
    },
  };

  const brain = await startBrain({
    provider: testProvider,
    limits: { sessionTtlMs: 5000 },
    clock: () => now,
  });
  t.after(() => brain.close());

  const health = JSON.parse((await httpRequest(brain.baseUrl, '/healthz')).text);
  assert.equal(health.limits.max_concurrent_turns, 1);

  const s1 = JSON.parse(
    (await httpRequest(brain.baseUrl, '/v1/sessions', { method: 'POST' })).text,
  );
  const s2 = JSON.parse(
    (await httpRequest(brain.baseUrl, '/v1/sessions', { method: 'POST' })).text,
  );
  assert.equal(s1.limits.max_concurrent_turns, 1);

  // Start turn on session 1 (acquires the single global slot).
  const t1 = await httpRequest(brain.baseUrl, `/v1/sessions/${s1.session_id}/turns`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ turn_id: 'g1', text: 'first' }),
  });
  assert.equal(t1.status, 202);
  assert.equal(brain.store.activeTurnCount, 1);
  assert.equal(providerCalls, 1);

  // Concurrent unique turn on session 2 is rejected with retryable 429 and no side effects.
  const busy = await httpRequest(brain.baseUrl, `/v1/sessions/${s2.session_id}/turns`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ turn_id: 'g2', text: 'second' }),
  });
  assert.equal(busy.status, 429);
  const busyJson = JSON.parse(busy.text);
  assert.equal(busyJson.error.code, 'rate_limited');
  assert.equal(busyJson.error.retryable, true);
  assert.equal(providerCalls, 1);

  const s2SnapBusy = JSON.parse(
    (await httpRequest(brain.baseUrl, `/v1/sessions/${s2.session_id}`)).text,
  );
  assert.deepEqual(s2SnapBusy.turns, []);
  assert.equal(s2SnapBusy.active_turn_id, null);
  assert.equal(s2SnapBusy.last_event_id, 0);

  // Idempotent same-turn retry on session 1 must still succeed while slot is held.
  const retrySame = await httpRequest(brain.baseUrl, `/v1/sessions/${s1.session_id}/turns`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ turn_id: 'g1', text: 'first' }),
  });
  assert.equal(retrySame.status, 200);
  assert.equal(JSON.parse(retrySame.text).duplicate, true);
  assert.equal(providerCalls, 1);

  // Different body for same turn_id still returns 409 while slot is held.
  const retryConflict = await httpRequest(brain.baseUrl, `/v1/sessions/${s1.session_id}/turns`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ turn_id: 'g1', text: 'changed' }),
  });
  assert.equal(retryConflict.status, 409);
  assert.equal(JSON.parse(retryConflict.text).error.code, 'turn_conflict');

  // 1) Release on completion.
  currentGate.resolve();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(brain.store.activeTurnCount, 0);

  // 2) Session 2 can now run; test release on error.
  currentGate = createDeferred();
  shouldFail = true;
  const t2Err = await httpRequest(brain.baseUrl, `/v1/sessions/${s2.session_id}/turns`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ turn_id: 'g2', text: 'second' }),
  });
  assert.equal(t2Err.status, 202);
  assert.equal(brain.store.activeTurnCount, 1);
  currentGate.resolve();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(brain.store.activeTurnCount, 0);
  const t2Snap = JSON.parse(
    (await httpRequest(brain.baseUrl, `/v1/sessions/${s2.session_id}/turns/g2`)).text,
  );
  assert.equal(t2Snap.status, 'error');

  // 3) Release on cancel.
  currentGate = createDeferred();
  shouldFail = false;
  const t3 = await httpRequest(brain.baseUrl, `/v1/sessions/${s1.session_id}/turns`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ turn_id: 'g3', text: 'cancel slot' }),
  });
  assert.equal(t3.status, 202);
  assert.equal(brain.store.activeTurnCount, 1);
  const c3 = await httpRequest(brain.baseUrl, `/v1/sessions/${s1.session_id}/turns/g3/cancel`, {
    method: 'POST',
  });
  assert.equal(c3.status, 200);
  assert.equal(brain.store.activeTurnCount, 0);
  currentGate.resolve();

  // 4) Release on session TTL expiry.
  currentGate = createDeferred();
  const t4 = await httpRequest(brain.baseUrl, `/v1/sessions/${s2.session_id}/turns`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ turn_id: 'g4', text: 'expire slot' }),
  });
  assert.equal(t4.status, 202);
  assert.equal(brain.store.activeTurnCount, 1);
  now += 6000;
  brain.store.pruneExpiredSessions();
  assert.equal(brain.store.activeTurnCount, 0);
  currentGate.resolve();

  // Fresh session succeeds after expiry released slot.
  const s3 = JSON.parse(
    (await httpRequest(brain.baseUrl, '/v1/sessions', { method: 'POST' })).text,
  );
  currentGate = createDeferred();
  const t5 = await httpRequest(brain.baseUrl, `/v1/sessions/${s3.session_id}/turns`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ turn_id: 'g5', text: 'after expiry' }),
  });
  assert.equal(t5.status, 202);
  assert.equal(brain.store.activeTurnCount, 1);
  currentGate.resolve();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(brain.store.activeTurnCount, 0);
});

test('enforces body size cap, rejects client-supplied URLs, TTL expiry, and maxSessions eviction', async (t) => {
  let now = 1000;
  const brain = await startBrain({
    provider: createUnconfiguredProvider(),
    limits: {
      maxRequestBodyBytes: 128,
      maxSessions: 2,
      sessionTtlMs: 5000,
    },
    clock: () => now,
  });
  t.after(() => brain.close());

  const s1 = JSON.parse(
    (await httpRequest(brain.baseUrl, '/v1/sessions', { method: 'POST' })).text,
  );

  // Reject client-supplied URL / unsupported fields.
  const badField = await httpRequest(
    brain.baseUrl,
    `/v1/sessions/${s1.session_id}/turns`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        turn_id: 'u1',
        text: 'hi',
        base_url: 'http://evil.invalid',
      }),
    },
  );
  assert.equal(badField.status, 400);
  assert.equal(JSON.parse(badField.text).error.code, 'invalid_request');

  // Enforce request body byte limit.
  const bigBody = JSON.stringify({ turn_id: 'big1', text: 'x'.repeat(200) });
  const bigRes = await httpRequest(
    brain.baseUrl,
    `/v1/sessions/${s1.session_id}/turns`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: bigBody,
    },
  );
  assert.equal(bigRes.status, 413);
  assert.equal(JSON.parse(bigRes.text).error.code, 'history_limit_exceeded');

  // Max sessions eviction drops oldest idle session (s1).
  now += 100;
  const s2 = JSON.parse(
    (await httpRequest(brain.baseUrl, '/v1/sessions', { method: 'POST' })).text,
  );
  now += 100;
  const s3 = JSON.parse(
    (await httpRequest(brain.baseUrl, '/v1/sessions', { method: 'POST' })).text,
  );

  const s1After = await httpRequest(brain.baseUrl, `/v1/sessions/${s1.session_id}`);
  assert.equal(s1After.status, 404);
  assert.equal(JSON.parse(s1After.text).error.code, 'session_not_found');

  const s2After = await httpRequest(brain.baseUrl, `/v1/sessions/${s2.session_id}`);
  assert.equal(s2After.status, 200);
  const s3After = await httpRequest(brain.baseUrl, `/v1/sessions/${s3.session_id}`);
  assert.equal(s3After.status, 200);

  // Idle TTL expiration removes remaining sessions.
  now += 6000;
  const s3Expired = await httpRequest(brain.baseUrl, `/v1/sessions/${s3.session_id}`);
  assert.equal(s3Expired.status, 404);
  assert.equal(JSON.parse(s3Expired.text).error.code, 'session_not_found');
});
