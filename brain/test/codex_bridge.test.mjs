import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

import { createCodexStdioBridge } from '../src/codex/bridge.mjs';

function createMockTransport({ onWrite = () => {} } = {}) {
  const transport = new EventEmitter();
  const stdout = new EventEmitter();
  const written = [];
  const stdin = {
    destroyed: false,
    writableEnded: false,
    write(chunk) {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      const parsed = JSON.parse(text.trim());
      written.push(parsed);
      onWrite(parsed, { transport, stdout, send, sendRaw, written });
    },
  };
  transport.stdin = stdin;
  transport.stdout = stdout;

  function send(frame) {
    stdout.emit('data', Buffer.from(`${JSON.stringify(frame)}\n`, 'utf8'));
  }

  function sendRaw(buf) {
    stdout.emit('data', buf);
  }

  return { transport, stdout, stdin, written, send, sendRaw };
}

function makeThreadResponse(threadId) {
  return {
    approvalPolicy: 'on-request',
    approvalsReviewer: 'user',
    cwd: '/tmp/isolated',
    model: 'gpt-5-codex',
    modelProvider: 'openai',
    sandbox: { type: 'readOnly', networkAccess: false },
    thread: {
      id: threadId,
      cliVersion: '0.178.0-alpha.5',
      createdAt: 1734600000,
      cwd: '/tmp/isolated',
      ephemeral: true,
      modelProvider: 'openai',
      preview: '',
      projectId: null,
      sessionId: 'native_sess_1',
      source: 'appServer',
      status: { type: 'idle' },
      turns: [],
      updatedAt: 1734600000,
    },
  };
}

function makeTurn(id, status = 'inProgress', error = null) {
  return {
    id,
    items: [],
    status,
    error,
  };
}

async function setupReadyBridge(opts = {}) {
  const events = [];
  const mock = createMockTransport({
    onWrite(frame, ctx) {
      if (frame.method === 'initialize') {
        ctx.send({
          id: frame.id,
          result: {
            codexHome: '/Users/secret/.codex',
            platformFamily: 'unix',
            platformOs: 'macos',
            userAgent: 'codex-test/0.178.0-alpha.5',
          },
        });
        return;
      }
      if (opts.onWrite) {
        opts.onWrite(frame, ctx);
      }
    },
  });

  const bridge = createCodexStdioBridge({
    transport: mock.transport,
    limits: opts.limits,
    onEvent: (ev) => events.push(ev),
  });

  await bridge.initialize();
  return { bridge, mock, events };
}

async function withDeadlineWait(promise, timeoutMs = 1000) {
  let timer = null;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for deadline test after ${timeoutMs}ms.`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([promise, guard]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

test('bridge requires injected process-like transport and exposes no arbitrary RPC method', () => {
  assert.throws(() => createCodexStdioBridge(), TypeError);
  assert.throws(() => createCodexStdioBridge({ transport: {} }), TypeError);

  const mock = createMockTransport();
  const bridge = createCodexStdioBridge({ transport: mock.transport });
  assert.equal('request' in bridge, false);
  assert.equal('send' in bridge, false);
  assert.equal('sendRaw' in bridge, false);
  assert.equal('spawn' in bridge, false);
  bridge.dispose();
});

test('full handshake, single-new-text multi-turn lifecycle, equal repeated deltas, and fragmented UTF-8', async () => {
  let threadCount = 0;
  let turnCount = 0;
  const { bridge, mock, events } = await setupReadyBridge({
    onWrite(frame, ctx) {
      if (frame.method === 'thread/start') {
        threadCount += 1;
        ctx.send({ id: frame.id, result: makeThreadResponse(`thr_${threadCount}`) });
        return;
      }
      if (frame.method === 'turn/start') {
        turnCount += 1;
        const turnId = `trn_${turnCount}`;
        ctx.send({ id: frame.id, result: { turn: makeTurn(turnId, 'inProgress') } });
        ctx.send({
          method: 'turn/started',
          params: { threadId: frame.params.threadId, turn: makeTurn(turnId, 'inProgress') },
        });
        if (turnCount === 1) {
          // Repeated equal-text deltas MUST NOT be deduplicated (no sequence ID upstream).
          const d1 = JSON.stringify({
            method: 'item/agentMessage/delta',
            params: { threadId: frame.params.threadId, turnId, itemId: 'msg_1', delta: 'ha ' },
          });
          const d2 = JSON.stringify({
            method: 'item/agentMessage/delta',
            params: { threadId: frame.params.threadId, turnId, itemId: 'msg_1', delta: 'ha ' },
          });
          const d3 = JSON.stringify({
            method: 'item/agentMessage/delta',
            params: { threadId: frame.params.threadId, turnId, itemId: 'msg_1', delta: '👋' },
          });
          const chunk = Buffer.from(`${d1}\r\n${d2}\n${d3}\n`, 'utf8');
          for (let i = 0; i < chunk.byteLength; i += 3) {
            ctx.sendRaw(chunk.subarray(i, Math.min(i + 3, chunk.byteLength)));
          }
          ctx.send({
            method: 'turn/completed',
            params: { threadId: frame.params.threadId, turn: makeTurn(turnId, 'completed') },
          });
          // Duplicate terminal notification must be suppressed.
          ctx.send({
            method: 'turn/completed',
            params: { threadId: frame.params.threadId, turn: makeTurn(turnId, 'completed') },
          });
        } else {
          ctx.send({
            method: 'item/agentMessage/delta',
            params: { threadId: frame.params.threadId, turnId, itemId: 'msg_2', delta: 'second reply' },
          });
          ctx.send({
            method: 'turn/completed',
            params: { threadId: frame.params.threadId, turn: makeTurn(turnId, 'completed') },
          });
        }
      }
    },
  });

  // Handshake order: initialize request then initialized notification.
  assert.equal(mock.written[0].method, 'initialize');
  assert.equal(mock.written[1].method, 'initialized');
  assert.equal('id' in mock.written[1], false);
  // codexHome must not be leaked in serverInfo.
  assert.equal('codexHome' in bridge.serverInfo, false);

  const s = await bridge.startSession({ sessionId: 'sess_1' });
  assert.equal(s.thread_id, 'thr_1');
  assert.equal(s.duplicate, false);

  const t1 = await bridge.submitTurn({ sessionId: 'sess_1', turnId: 'turn_1', text: 'First question' });
  const r1 = await t1.completion;
  assert.equal(r1.status, 'completed');
  assert.equal(r1.outcome, 'completed');
  assert.equal(r1.assistant_text, 'ha ha 👋');

  const t2 = await bridge.submitTurn({ sessionId: 'sess_1', turnId: 'turn_2', text: 'Follow up' });
  const r2 = await t2.completion;
  assert.equal(r2.status, 'completed');
  assert.equal(r2.assistant_text, 'second reply');

  // Second turn/start sends ONLY the new text (not full history).
  const turnStarts = mock.written.filter((f) => f.method === 'turn/start');
  assert.equal(turnStarts.length, 2);
  assert.deepEqual(turnStarts[0].params, {
    threadId: 'thr_1',
    input: [{ type: 'text', text: 'First question' }],
  });
  assert.deepEqual(turnStarts[1].params, {
    threadId: 'thr_1',
    input: [{ type: 'text', text: 'Follow up' }],
  });

  // Local event IDs strictly monotonic and duplicate turn/completed suppressed.
  assert.deepEqual(
    events.map((e) => e.event_id),
    events.map((_, i) => i + 1),
  );
  const completedEvents = events.filter((e) => e.type === 'turn.completed');
  assert.equal(completedEvents.length, 2);
  const deltaTexts = events.filter((e) => e.type === 'message.delta').map((e) => e.data.text);
  assert.deepEqual(deltaTexts, ['ha ', 'ha ', '👋', 'second reply']);

  bridge.dispose();
});

test('early notifications before turn/start response are buffered and drained in order', async () => {
  const { bridge, events } = await setupReadyBridge({
    onWrite(frame, ctx) {
      if (frame.method === 'thread/start') {
        ctx.send({ id: frame.id, result: makeThreadResponse('thr_early') });
        return;
      }
      if (frame.method === 'turn/start') {
        // Emit turn/started, initial deltas, duplicate turn/started BEFORE responding to turn/start!
        ctx.send({
          method: 'turn/started',
          params: { threadId: 'thr_early', turn: makeTurn('trn_early', 'inProgress') },
        });
        ctx.send({
          method: 'turn/started',
          params: { threadId: 'thr_early', turn: makeTurn('trn_early', 'inProgress') },
        });
        ctx.send({
          method: 'item/agentMessage/delta',
          params: { threadId: 'thr_early', turnId: 'trn_early', itemId: 'i1', delta: 'first-' },
        });
        ctx.send({
          method: 'item/agentMessage/delta',
          params: { threadId: 'thr_early', turnId: 'trn_early', itemId: 'i1', delta: 'second' },
        });
        ctx.send({
          method: 'turn/completed',
          params: { threadId: 'thr_early', turn: makeTurn('trn_early', 'completed') },
        });
        // Now send the RPC response.
        ctx.send({ id: frame.id, result: { turn: makeTurn('trn_early', 'inProgress') } });
      }
    },
  });

  await bridge.startSession({ sessionId: 'sess_e' });
  const submitted = await bridge.submitTurn({ sessionId: 'sess_e', turnId: 't_e', text: 'hi' });
  const finalRes = await submitted.completion;

  assert.equal(finalRes.status, 'completed');
  assert.equal(finalRes.assistant_text, 'first-second');
  assert.equal(events.filter((e) => e.type === 'turn.started').length, 1);
  assert.equal(events.filter((e) => e.type === 'turn.completed').length, 1);

  bridge.dispose();
});

test('dedup same client turnId/same text, conflict on different body, and no blind replay on uncertain turn', async () => {
  let turnStartCount = 0;
  const { bridge } = await setupReadyBridge({
    limits: { requestTimeoutMs: 40, turnTimeoutMs: 500, turnIdleTimeoutMs: 500 },
    onWrite(frame, ctx) {
      if (frame.method === 'thread/start') {
        ctx.send({ id: frame.id, result: makeThreadResponse('thr_dup') });
        return;
      }
      if (frame.method === 'turn/start') {
        turnStartCount += 1;
        // Intentionally drop ack so turn becomes uncertain on request timeout.
      }
    },
  });

  await bridge.startSession({ sessionId: 'sess_d' });
  const first = await withDeadlineWait(
    bridge.submitTurn({ sessionId: 'sess_d', turnId: 'turn_x', text: 'hello' }),
    1000,
  );
  assert.equal(first.duplicate, false);
  assert.equal(first.turn.status, 'uncertain');
  assert.equal(first.turn.uncertain, true);
  assert.equal(turnStartCount, 1);

  // Same turnId + same text -> dedup without re-sending turn/start.
  const retry = await bridge.submitTurn({ sessionId: 'sess_d', turnId: 'turn_x', text: '  hello  ' });
  assert.equal(retry.duplicate, true);
  assert.equal(retry.turn.uncertain, true);
  assert.equal(turnStartCount, 1);

  // Same turnId + different text -> 409 conflict.
  await assert.rejects(
    () => bridge.submitTurn({ sessionId: 'sess_d', turnId: 'turn_x', text: 'different body' }),
    (err) => err.code === 'turn_conflict' && err.statusCode === 409,
  );

  // New turn on uncertain thread must NOT replay blindly.
  await assert.rejects(
    () => bridge.submitTurn({ sessionId: 'sess_d', turnId: 'turn_y', text: 'new text' }),
    (err) => err.code === 'turn_conflict',
  );
  assert.equal(turnStartCount, 1);

  bridge.dispose();
});

test('narrow params deny caller config/cwd/policy fields and session-thread isolation holds', async () => {
  const { bridge } = await setupReadyBridge({
    onWrite(frame, ctx) {
      if (frame.method === 'thread/start') {
        ctx.send({ id: frame.id, result: makeThreadResponse('thr_iso') });
        return;
      }
      if (frame.method === 'thread/resume') {
        ctx.send({ id: frame.id, result: makeThreadResponse(frame.params.threadId) });
      }
    },
  });

  await assert.rejects(
    () => bridge.startSession({ sessionId: 's1', cwd: '/etc', config: { sandbox: 'danger-full-access' } }),
    (err) => err.code === 'invalid_request',
  );
  await bridge.startSession({ sessionId: 's1' });
  await assert.rejects(
    () => bridge.resumeSession({ sessionId: 's2', threadId: 'thr_iso' }),
    (err) => err.code === 'turn_conflict',
  );
  await assert.rejects(
    () => bridge.submitTurn({ sessionId: 's1', turnId: 't1', text: 'hi', approvalPolicy: 'never' }),
    (err) => err.code === 'invalid_request',
  );
  await assert.rejects(
    () => bridge.submitTurn({ sessionId: 's1', turnId: 't1', text: 'hi', messages: [{ role: 'user', content: 'old' }] }),
    (err) => err.code === 'invalid_request',
  );

  bridge.dispose();
});

test('server-initiated requests are denied with bounded JSON-RPC error and tool events are flagged honestly', async () => {
  const { bridge, mock, events } = await setupReadyBridge({
    onWrite(frame, ctx) {
      if (frame.method === 'thread/start') {
        ctx.send({ id: frame.id, result: makeThreadResponse('thr_tool') });
        return;
      }
      if (frame.method === 'turn/start') {
        ctx.send({ id: frame.id, result: { turn: makeTurn('trn_tool', 'inProgress') } });
      }
    },
  });

  await bridge.startSession({ sessionId: 's_tool' });
  const sub = await bridge.submitTurn({ sessionId: 's_tool', turnId: 't_tool', text: 'hi' });

  // Server sends approval, dynamic tool call, and auth refresh requests.
  for (const [id, method] of [
    ['req_1', 'item/commandExecution/requestApproval'],
    ['req_2', 'item/tool/call'],
    ['req_3', 'account/chatgptAuthTokens/refresh'],
  ]) {
    mock.send({ id, method, params: { secret: 'do-not-leak' } });
  }

  // Server emits unsupported tool item twice with same id (dedup by item_id).
  const toolItem = {
    method: 'item/started',
    params: {
      threadId: 'thr_tool',
      turnId: 'trn_tool',
      item: {
        id: 'tool_99',
        type: 'mcpToolCall',
        server: 'fs',
        tool: 'readFile',
        arguments: { path: '/secret' },
        status: 'inProgress',
      },
    },
  };
  mock.send(toolItem);
  mock.send(toolItem);

  mock.send({
    method: 'item/agentMessage/delta',
    params: { threadId: 'thr_tool', turnId: 'trn_tool', itemId: 'm1', delta: 'ok' },
  });
  mock.send({
    method: 'turn/completed',
    params: { threadId: 'thr_tool', turn: makeTurn('trn_tool', 'completed') },
  });
  await sub.completion;

  const errorReplies = mock.written.filter((f) => 'error' in f && !('method' in f));
  assert.equal(errorReplies.length, 3);
  assert.deepEqual(errorReplies.map((r) => r.id), ['req_1', 'req_2', 'req_3']);
  for (const r of errorReplies) {
    assert.equal(r.error.code, -32001);
  }

  const toolEvents = events.filter((e) => e.type === 'codex.unsupported_tool_event');
  assert.equal(toolEvents.length, 1);
  assert.equal(toolEvents[0].data.item_type, 'mcpToolCall');
  assert.equal(toolEvents[0].data.upstream_prevention_proven, false);
  assert.equal(JSON.stringify(toolEvents[0]).includes('/secret'), false);

  bridge.dispose();
});

test('interrupt ack alone does not confirm cancel; waits for turn/completed interrupted or honest completed race', async () => {
  // Case 1: Ack arrives, then turn/completed interrupted arrives.
  {
    const { bridge, mock } = await setupReadyBridge({
      limits: { interruptTimeoutMs: 200 },
      onWrite(frame, ctx) {
        if (frame.method === 'thread/start') {
          ctx.send({ id: frame.id, result: makeThreadResponse('thr_i1') });
        } else if (frame.method === 'turn/start') {
          ctx.send({ id: frame.id, result: { turn: makeTurn('trn_i1', 'inProgress') } });
        } else if (frame.method === 'turn/interrupt') {
          // Send ACK immediately, delay terminal notification.
          ctx.send({ id: frame.id, result: {} });
        }
      },
    });

    await bridge.startSession({ sessionId: 's_i1' });
    await bridge.submitTurn({ sessionId: 's_i1', turnId: 't_i1', text: 'long' });

    let resolved = false;
    const cancelPromise = bridge.interruptTurn({ sessionId: 's_i1', turnId: 't_i1' }).then((r) => {
      resolved = true;
      return r;
    });

    await new Promise((r) => setTimeout(r, 25));
    assert.equal(resolved, false); // Ack alone must NOT resolve cancel!

    mock.send({
      method: 'turn/completed',
      params: { threadId: 'thr_i1', turn: makeTurn('trn_i1', 'interrupted') },
    });
    const res = await cancelPromise;
    assert.equal(res.status, 'cancelled');
    assert.equal(res.cancelled, true);
    assert.equal(res.outcome, 'cancelled');
    assert.equal(res.acked, true);
    bridge.dispose();
  }

  // Case 2: Completed race returns honest completed.
  {
    const { bridge, mock } = await setupReadyBridge({
      limits: { interruptTimeoutMs: 200 },
      onWrite(frame, ctx) {
        if (frame.method === 'thread/start') {
          ctx.send({ id: frame.id, result: makeThreadResponse('thr_i2') });
        } else if (frame.method === 'turn/start') {
          ctx.send({ id: frame.id, result: { turn: makeTurn('trn_i2', 'inProgress') } });
        } else if (frame.method === 'turn/interrupt') {
          ctx.send({ id: frame.id, result: {} });
          ctx.send({
            method: 'item/agentMessage/delta',
            params: { threadId: 'thr_i2', turnId: 'trn_i2', itemId: 'm2', delta: 'done' },
          });
          ctx.send({
            method: 'turn/completed',
            params: { threadId: 'thr_i2', turn: makeTurn('trn_i2', 'completed') },
          });
        }
      },
    });

    await bridge.startSession({ sessionId: 's_i2' });
    await bridge.submitTurn({ sessionId: 's_i2', turnId: 't_i2', text: 'race' });
    const res = await bridge.interruptTurn({ sessionId: 's_i2', turnId: 't_i2' });
    assert.equal(res.status, 'completed');
    assert.equal(res.cancelled, false);
    assert.equal(res.outcome, 'completed');
    assert.equal(mock.written.some((f) => f.method === 'turn/interrupt'), true);
    bridge.dispose();
  }

  // Case 3: Interrupt ACK succeeds but turn/completed never arrives -> unknown.
  {
    const { bridge } = await setupReadyBridge({
      limits: { interruptTimeoutMs: 40 },
      onWrite(frame, ctx) {
        if (frame.method === 'thread/start') {
          ctx.send({ id: frame.id, result: makeThreadResponse('thr_i3') });
        } else if (frame.method === 'turn/start') {
          ctx.send({ id: frame.id, result: { turn: makeTurn('trn_i3', 'inProgress') } });
        } else if (frame.method === 'turn/interrupt') {
          ctx.send({ id: frame.id, result: {} });
        }
      },
    });

    await bridge.startSession({ sessionId: 's_i3' });
    await bridge.submitTurn({ sessionId: 's_i3', turnId: 't_i3', text: 'stuck' });
    const res = await withDeadlineWait(
      bridge.interruptTurn({ sessionId: 's_i3', turnId: 't_i3' }),
      1000,
    );
    assert.equal(res.status, 'unknown');
    assert.equal(res.cancelled, false);
    assert.equal(res.acked, true);
    assert.equal(res.cancellation_unknown, true);
    bridge.dispose();
  }

  // Case 4: Failed cancel RPC -> unknown, not cancelled.
  {
    const { bridge } = await setupReadyBridge({
      limits: { interruptTimeoutMs: 200 },
      onWrite(frame, ctx) {
        if (frame.method === 'thread/start') {
          ctx.send({ id: frame.id, result: makeThreadResponse('thr_i4') });
        } else if (frame.method === 'turn/start') {
          ctx.send({ id: frame.id, result: { turn: makeTurn('trn_i4', 'inProgress') } });
        } else if (frame.method === 'turn/interrupt') {
          ctx.send({ id: frame.id, error: { code: -32603, message: 'internal failure' } });
        }
      },
    });

    await bridge.startSession({ sessionId: 's_i4' });
    await bridge.submitTurn({ sessionId: 's_i4', turnId: 't_i4', text: 'fail cancel' });
    const res = await bridge.interruptTurn({ sessionId: 's_i4', turnId: 't_i4' });
    assert.equal(res.status, 'unknown');
    assert.equal(res.cancelled, false);
    assert.equal(res.acked, false);
    assert.equal(res.cancellation_unknown, true);
    bridge.dispose();
  }
});

test('error willRetry is nonterminal while willRetry false and rate limit errors terminate cleanly', async () => {
  const { bridge, mock, events } = await setupReadyBridge({
    onWrite(frame, ctx) {
      if (frame.method === 'thread/start') {
        ctx.send({ id: frame.id, result: makeThreadResponse('thr_r') });
      } else if (frame.method === 'turn/start') {
        const id = frame.params.input[0].text === 'retry-ok' ? 'trn_r1' : 'trn_r2';
        ctx.send({ id: frame.id, result: { turn: makeTurn(id, 'inProgress') } });
      }
    },
  });

  await bridge.startSession({ sessionId: 's_r' });

  const s1 = await bridge.submitTurn({ sessionId: 's_r', turnId: 't_r1', text: 'retry-ok' });
  mock.send({
    method: 'error',
    params: {
      threadId: 'thr_r',
      turnId: 'trn_r1',
      willRetry: true,
      error: { codexErrorInfo: 'rateLimitExceeded', message: 'secret retry msg' },
    },
  });
  mock.send({
    method: 'account/rateLimits/updated',
    params: {
      rateLimits: {
        planType: 'private_plan',
        rateLimitReachedType: 'rate_limit_reached',
        primary: { usedPercent: 95, windowDurationMins: 300, resetsAt: 1734600000 },
      },
    },
  });
  mock.send({
    method: 'item/agentMessage/delta',
    params: { threadId: 'thr_r', turnId: 'trn_r1', itemId: 'm1', delta: 'recovered' },
  });
  mock.send({
    method: 'turn/completed',
    params: { threadId: 'thr_r', turn: makeTurn('trn_r1', 'completed') },
  });
  const r1 = await s1.completion;
  assert.equal(r1.status, 'completed');
  assert.equal(r1.assistant_text, 'recovered');
  assert.equal(events.filter((e) => e.type === 'codex.turn_retry').length, 1);
  assert.equal(events.filter((e) => e.type === 'codex.rate_limits').length, 1);
  assert.equal(JSON.stringify(events).includes('secret retry msg'), false);
  assert.equal(JSON.stringify(events).includes('private_plan'), false);

  const s2 = await bridge.submitTurn({ sessionId: 's_r', turnId: 't_r2', text: 'retry-fail' });
  mock.send({
    method: 'error',
    params: {
      threadId: 'thr_r',
      turnId: 'trn_r2',
      willRetry: false,
      error: { codexErrorInfo: 'usageLimitExceeded', message: 'private billing msg' },
    },
  });
  const r2 = await s2.completion;
  assert.equal(r2.status, 'error');
  assert.equal(r2.error.code, 'rate_limited');
  assert.equal(r2.error.retryable, false);
  assert.equal(JSON.stringify(r2).includes('private billing msg'), false);

  bridge.dispose();
});

test('process exit fails pending work, detaches listeners, marks cancel unknown, and does not auto-restart', async () => {
  const { bridge, mock } = await setupReadyBridge({
    onWrite(frame, ctx) {
      if (frame.method === 'thread/start') {
        ctx.send({ id: frame.id, result: makeThreadResponse('thr_exit') });
      } else if (frame.method === 'turn/start') {
        ctx.send({ id: frame.id, result: { turn: makeTurn('trn_exit', 'inProgress') } });
      }
    },
  });

  await bridge.startSession({ sessionId: 's_exit' });
  const sub = await bridge.submitTurn({ sessionId: 's_exit', turnId: 't_exit', text: 'hello' });
  const cancelPromise = bridge.interruptTurn({ sessionId: 's_exit', turnId: 't_exit' });

  assert.ok(mock.transport.listenerCount('exit') > 0);
  assert.ok(mock.stdout.listenerCount('data') > 0);

  mock.transport.emit('exit', 1, null);

  const [turnRes, cancelRes] = await Promise.all([sub.completion, cancelPromise]);
  assert.equal(turnRes.status, 'uncertain');
  assert.equal(turnRes.cancellation_unknown, true);
  assert.equal(cancelRes.status, 'unknown');
  assert.equal(cancelRes.cancelled, false);
  assert.equal(cancelRes.cancellation_unknown, true);

  assert.equal(bridge.closed, true);
  assert.equal(mock.transport.listenerCount('exit'), 0);
  assert.equal(mock.stdout.listenerCount('data'), 0);

  // No auto-restart.
  await assert.rejects(
    () => bridge.initialize(),
    (err) => err.code === 'provider_unavailable',
  );
  await assert.rejects(
    () => bridge.startSession({ sessionId: 's_after' }),
    (err) => err.code === 'provider_unavailable',
  );
});

test('bounds enforce maxAssistantChars, maxSessions, and maxEarlyNotificationsPerThread', async () => {
  // Output limit exceeded.
  {
    const { bridge, mock, events } = await setupReadyBridge({
      limits: { maxAssistantChars: 5, interruptTimeoutMs: 50 },
      onWrite(frame, ctx) {
        if (frame.method === 'thread/start') {
          ctx.send({ id: frame.id, result: makeThreadResponse('thr_cap') });
        } else if (frame.method === 'turn/start') {
          ctx.send({ id: frame.id, result: { turn: makeTurn('trn_cap', 'inProgress') } });
        } else if (frame.method === 'turn/interrupt') {
          ctx.send({ id: frame.id, result: {} });
        }
      },
    });
    await bridge.startSession({ sessionId: 's_cap' });
    const sub = await bridge.submitTurn({ sessionId: 's_cap', turnId: 't_cap', text: 'hi' });
    mock.send({
      method: 'item/agentMessage/delta',
      params: { threadId: 'thr_cap', turnId: 'trn_cap', itemId: 'm1', delta: '123456789' },
    });
    const res = await sub.completion;
    assert.equal(res.status, 'error');
    assert.equal(res.outcome, 'output_limit_exceeded');
    assert.equal(res.assistant_text, '12345');
    assert.equal(res.cancellation_unknown, true);
    assert.equal(events.find((e) => e.type === 'turn.error').data.partial_length, 5);
    // Interrupt ACK alone does not unlock native occupancy until turn/completed arrives.
    assert.equal(bridge.getSession('s_cap').active_turn_id, 't_cap');
    assert.equal(bridge.getSession('s_cap').thread_uncertain, true);
    await assert.rejects(
      () => bridge.submitTurn({ sessionId: 's_cap', turnId: 't_cap_next', text: 'next' }),
      (err) => err.code === 'turn_conflict' && err.statusCode === 409,
    );
    bridge.dispose();
  }

  // Max sessions evicts oldest idle session cleanly.
  {
    let n = 0;
    const { bridge } = await setupReadyBridge({
      limits: { maxSessions: 1 },
      onWrite(frame, ctx) {
        if (frame.method === 'thread/start') {
          n += 1;
          ctx.send({ id: frame.id, result: makeThreadResponse(`thr_ms_${n}`) });
        }
      },
    });
    await bridge.startSession({ sessionId: 's_old' });
    await bridge.startSession({ sessionId: 's_new' });
    assert.throws(
      () => bridge.getSession('s_old'),
      (err) => err.code === 'session_not_found',
    );
    assert.equal(bridge.getSession('s_new').thread_id, 'thr_ms_2');
    bridge.dispose();
  }

  // Max early notifications overflow fails turn uncertain instead of unbounded buffering.
  {
    const { bridge } = await setupReadyBridge({
      limits: { maxEarlyNotificationsPerThread: 2, requestTimeoutMs: 200 },
      onWrite(frame, ctx) {
        if (frame.method === 'thread/start') {
          ctx.send({ id: frame.id, result: makeThreadResponse('thr_buf') });
        } else if (frame.method === 'turn/start') {
          for (let i = 0; i < 4; i += 1) {
            ctx.send({
              method: 'item/agentMessage/delta',
              params: { threadId: 'thr_buf', turnId: 'trn_buf', itemId: 'm1', delta: 'a' },
            });
          }
          ctx.send({ id: frame.id, result: { turn: makeTurn('trn_buf', 'inProgress') } });
        }
      },
    });
    await bridge.startSession({ sessionId: 's_buf' });
    const sub = await bridge.submitTurn({ sessionId: 's_buf', turnId: 't_buf', text: 'hi' });
    const res = await sub.completion;
    assert.equal(res.status, 'uncertain');
    assert.equal(res.error.code, 'provider_unavailable');
    bridge.dispose();
  }
});

test('duplicate RPC responses do not launch or complete twice while repeated equal text is preserved', async () => {
  let threadStartCount = 0;
  let turnStartCount = 0;
  const events = [];
  const mock = createMockTransport({
    onWrite(frame, ctx) {
      if (frame.method === 'initialize') {
        const initResult = {
          id: frame.id,
          result: {
            platformFamily: 'unix',
            platformOs: 'macos',
            userAgent: 'codex-test/0.178.0-alpha.5',
          },
        };
        ctx.send(initResult);
        // Duplicate initialize response must be ignored as unknown_response_id.
        ctx.send(initResult);
        return;
      }
      if (frame.method === 'thread/start') {
        threadStartCount += 1;
        const threadRes = { id: frame.id, result: makeThreadResponse('thr_dup_rpc') };
        ctx.send(threadRes);
        ctx.send(threadRes);
        return;
      }
      if (frame.method === 'turn/start') {
        turnStartCount += 1;
        ctx.send({ id: frame.id, result: { turn: makeTurn('trn_dup_rpc', 'inProgress') } });
        // Duplicate turn/start response (even with a different turn id / completed status)
        // must NOT re-launch, bind a second turn, or complete twice.
        ctx.send({ id: frame.id, result: { turn: makeTurn('trn_dup_rpc_second', 'completed') } });
        for (let i = 0; i < 3; i += 1) {
          ctx.send({
            method: 'item/agentMessage/delta',
            params: {
              threadId: 'thr_dup_rpc',
              turnId: 'trn_dup_rpc',
              itemId: 'msg_dup_1',
              delta: 'echo ',
            },
          });
        }
        ctx.send({
          method: 'turn/completed',
          params: { threadId: 'thr_dup_rpc', turn: makeTurn('trn_dup_rpc', 'completed') },
        });
        ctx.send({
          method: 'turn/completed',
          params: { threadId: 'thr_dup_rpc', turn: makeTurn('trn_dup_rpc', 'completed') },
        });
      }
    },
  });

  const bridge = createCodexStdioBridge({
    transport: mock.transport,
    onEvent: (ev) => events.push(ev),
  });

  await bridge.initialize();
  assert.equal(mock.written.filter((f) => f.method === 'initialized').length, 1);

  await bridge.startSession({ sessionId: 'sess_dup_rpc' });
  assert.equal(threadStartCount, 1);

  const submitted = await bridge.submitTurn({
    sessionId: 'sess_dup_rpc',
    turnId: 'turn_dup_rpc',
    text: 'repeat please',
  });
  const result = await submitted.completion;

  // Post-completion duplicate turn/start RPC response must also be ignored.
  const turnStartId = mock.written.find((f) => f.method === 'turn/start').id;
  mock.send({ id: turnStartId, result: { turn: makeTurn('trn_dup_rpc_late', 'completed') } });

  assert.equal(turnStartCount, 1);
  assert.equal(result.native_turn_id, 'trn_dup_rpc');
  assert.equal(result.status, 'completed');
  assert.equal(result.assistant_text, 'echo echo echo ');

  const protocolErrors = events.filter(
    (e) => e.type === 'codex.protocol_error' && e.data.code === 'unknown_response_id',
  );
  assert.equal(protocolErrors.length, 4);

  const sessionEvents = events.filter((e) => e.session_id === 'sess_dup_rpc');
  assert.deepEqual(
    sessionEvents.map((e) => e.event_id),
    sessionEvents.map((_, i) => i + 1),
  );
  assert.equal(sessionEvents.filter((e) => e.type === 'turn.started').length, 1);
  assert.equal(sessionEvents.filter((e) => e.type === 'turn.completed').length, 1);
  assert.deepEqual(
    sessionEvents.filter((e) => e.type === 'message.delta').map((e) => e.data.text),
    ['echo ', 'echo ', 'echo '],
  );

  bridge.dispose();
});

test('concurrent startSession and resumeSession reserve session IDs, native IDs, and capacity', async () => {
  // Same session concurrent startSession coalesces to one thread/start and preserves active turns.
  {
    const heldStarts = [];
    const { bridge, mock } = await setupReadyBridge({
      limits: { maxSessions: 1 },
      onWrite(frame, ctx) {
        if (frame.method === 'thread/start') {
          heldStarts.push({ frame, ctx });
        } else if (frame.method === 'turn/start') {
          ctx.send({ id: frame.id, result: { turn: makeTurn('trn_keep', 'inProgress') } });
        }
      },
    });

    const p1 = bridge.startSession({ sessionId: 'same' });
    const p2 = bridge.startSession({ sessionId: 'same' });
    assert.equal(heldStarts.length, 1);

    heldStarts[0].ctx.send({ id: heldStarts[0].frame.id, result: makeThreadResponse('thr_same_0') });
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.deepEqual(r1, { session_id: 'same', thread_id: 'thr_same_0', duplicate: false });
    assert.deepEqual(r2, { session_id: 'same', thread_id: 'thr_same_0', duplicate: true });

    await bridge.submitTurn({ sessionId: 'same', turnId: 't_keep', text: 'hello' });
    const r3 = await bridge.startSession({ sessionId: 'same' });
    assert.deepEqual(r3, { session_id: 'same', thread_id: 'thr_same_0', duplicate: true });
    assert.equal(bridge.getSession('same').thread_id, 'thr_same_0');
    assert.equal(bridge.getSession('same').active_turn_id, 't_keep');
    assert.equal(mock.written.filter((f) => f.method === 'thread/start').length, 1);
    bridge.dispose();
  }

  // Same session concurrent resumeSession coalesces; conflicting start/resume or same native ID under different session rejects.
  {
    const held = [];
    const { bridge } = await setupReadyBridge({
      limits: { maxSessions: 3 },
      onWrite(frame, ctx) {
        if (frame.method === 'thread/start' || frame.method === 'thread/resume') {
          held.push({ frame, ctx });
        }
      },
    });

    const pRes1 = bridge.resumeSession({ sessionId: 'res_same', threadId: 'thr_r0' });
    const pRes2 = bridge.resumeSession({ sessionId: 'res_same', threadId: 'thr_r0' });
    assert.equal(held.filter((h) => h.frame.method === 'thread/resume').length, 1);

    await assert.rejects(
      () => bridge.startSession({ sessionId: 'res_same' }),
      (err) => err.code === 'turn_conflict' && err.statusCode === 409,
    );
    await assert.rejects(
      () => bridge.resumeSession({ sessionId: 'res_same', threadId: 'thr_other' }),
      (err) => err.code === 'turn_conflict' && err.statusCode === 409,
    );
    await assert.rejects(
      () => bridge.resumeSession({ sessionId: 'res_conflict', threadId: 'thr_r0' }),
      (err) => err.code === 'turn_conflict' && err.statusCode === 409,
    );

    const pStartMix = bridge.startSession({ sessionId: 's_mix' });
    await assert.rejects(
      () => bridge.resumeSession({ sessionId: 's_mix', threadId: 'thr_mix' }),
      (err) => err.code === 'turn_conflict' && err.statusCode === 409,
    );

    held[0].ctx.send({ id: held[0].frame.id, result: makeThreadResponse('thr_r0') });
    held[1].ctx.send({ id: held[1].frame.id, result: makeThreadResponse('thr_mix_ok') });
    const [res1, res2, mix] = await Promise.all([pRes1, pRes2, pStartMix]);
    assert.deepEqual(res1, { session_id: 'res_same', thread_id: 'thr_r0', duplicate: false });
    assert.deepEqual(res2, { session_id: 'res_same', thread_id: 'thr_r0', duplicate: true });
    assert.deepEqual(mix, { session_id: 's_mix', thread_id: 'thr_mix_ok', duplicate: false });
    bridge.dispose();
  }

  // Distinct sessions with maxSessions: 1 cannot overflow while first startSession is in flight.
  {
    const heldStarts = [];
    const { bridge } = await setupReadyBridge({
      limits: { maxSessions: 1 },
      onWrite(frame, ctx) {
        if (frame.method === 'thread/start') {
          heldStarts.push({ frame, ctx });
        }
      },
    });

    const p1 = bridge.startSession({ sessionId: 'cap_1' });
    await assert.rejects(
      () => bridge.startSession({ sessionId: 'cap_2' }),
      (err) => err.code === 'rate_limited' && err.statusCode === 503,
    );
    assert.equal(heldStarts.length, 1);

    heldStarts[0].ctx.send({ id: heldStarts[0].frame.id, result: makeThreadResponse('thr_cap_1') });
    const r1 = await p1;
    assert.equal(r1.session_id, 'cap_1');
    assert.throws(
      () => bridge.getSession('cap_2'),
      (err) => err.code === 'session_not_found',
    );
    bridge.dispose();
  }

  // Returned native ID ownership collisions are rejected atomically even across start/resume races.
  {
    const held = [];
    const { bridge } = await setupReadyBridge({
      limits: { maxSessions: 4 },
      onWrite(frame, ctx) {
        if (frame.method === 'thread/start' || frame.method === 'thread/resume') {
          held.push({ frame, ctx });
        } else if (frame.method === 'turn/start') {
          ctx.send({ id: frame.id, result: { turn: makeTurn('trn_owner', 'inProgress') } });
        }
      },
    });

    const pA = bridge.startSession({ sessionId: 's_a' });
    const pB = bridge.startSession({ sessionId: 's_b' });
    held[0].ctx.send({ id: held[0].frame.id, result: makeThreadResponse('thr_dup_native') });
    await pA;
    await bridge.submitTurn({ sessionId: 's_a', turnId: 't_owner', text: 'active' });

    held[1].ctx.send({ id: held[1].frame.id, result: makeThreadResponse('thr_dup_native') });
    await assert.rejects(
      () => pB,
      (err) => err.code === 'turn_conflict' && err.statusCode === 409,
    );
    assert.equal(bridge.getSession('s_a').thread_id, 'thr_dup_native');
    assert.equal(bridge.getSession('s_a').active_turn_id, 't_owner');
    assert.throws(
      () => bridge.getSession('s_b'),
      (err) => err.code === 'session_not_found',
    );

    // In-flight resume reserves requested native ID against a concurrent startSession returning it.
    const pStartC = bridge.startSession({ sessionId: 's_c' });
    const pResumeD = bridge.resumeSession({ sessionId: 's_d', threadId: 'thr_res_owned' });
    held[2].ctx.send({ id: held[2].frame.id, result: makeThreadResponse('thr_res_owned') });
    await assert.rejects(
      () => pStartC,
      (err) => err.code === 'turn_conflict' && err.statusCode === 409,
    );
    held[3].ctx.send({ id: held[3].frame.id, result: makeThreadResponse('thr_res_owned') });
    const resD = await pResumeD;
    assert.deepEqual(resD, { session_id: 's_d', thread_id: 'thr_res_owned', duplicate: false });

    // Resume returning a different native ID already owned by s_d rejects without overwriting s_d.
    const pResumeE = bridge.resumeSession({ sessionId: 's_e', threadId: 'thr_req_e' });
    held[4].ctx.send({ id: held[4].frame.id, result: makeThreadResponse('thr_res_owned') });
    await assert.rejects(
      () => pResumeE,
      (err) => err.code === 'turn_conflict' && err.statusCode === 409,
    );
    assert.equal(bridge.getSession('s_d').thread_id, 'thr_res_owned');
    bridge.dispose();
  }
});

test('session reservations release on RPC error, timeout, and teardown without late re-registration', async () => {
  // Error and timeout release session ID, native resume ID, and capacity slot.
  {
    let attempt = 0;
    const { bridge } = await setupReadyBridge({
      limits: { maxSessions: 1, requestTimeoutMs: 40 },
      onWrite(frame, ctx) {
        if (frame.method === 'thread/start') {
          attempt += 1;
          if (attempt === 1) {
            ctx.send({ id: frame.id, error: { code: -32603, message: 'boom' } });
          } else {
            ctx.send({ id: frame.id, result: makeThreadResponse('thr_after_fail') });
          }
        } else if (frame.method === 'thread/resume') {
          attempt += 1;
          if (attempt === 2) {
            // Intentionally drop response to trigger timeout.
            return;
          }
          ctx.send({ id: frame.id, result: makeThreadResponse(frame.params.threadId) });
        }
      },
    });

    await assert.rejects(
      () => bridge.startSession({ sessionId: 's_retry' }),
      (err) => err.code === 'provider_unavailable',
    );
    await assert.rejects(
      () => withDeadlineWait(bridge.resumeSession({ sessionId: 's_retry', threadId: 'thr_to' }), 1000),
      (err) => err.timedOut === true,
    );
    const ok = await bridge.resumeSession({ sessionId: 's_retry', threadId: 'thr_to' });
    assert.deepEqual(ok, { session_id: 's_retry', thread_id: 'thr_to', duplicate: false });
    bridge.dispose();
  }

  // Teardown clears reservations and blocks late responses from re-registering.
  {
    let heldFrame = null;
    const { bridge, mock } = await setupReadyBridge({
      onWrite(frame) {
        if (frame.method === 'thread/start') {
          heldFrame = frame;
        }
      },
    });

    const p1 = bridge.startSession({ sessionId: 's_late' });
    const p2 = bridge.startSession({ sessionId: 's_late' });
    bridge.dispose();

    await Promise.all([
      assert.rejects(() => p1, (err) => err.code === 'provider_unavailable'),
      assert.rejects(() => p2, (err) => err.code === 'provider_unavailable'),
    ]);
    mock.send({ id: heldFrame.id, result: makeThreadResponse('thr_late') });
    assert.throws(
      () => bridge.getSession('s_late'),
      (err) => err.code === 'session_not_found',
    );
  }
});

test('output limit locks native thread until validated native terminal without duplicate local terminals or delta growth', async () => {
  // Case 1: Interrupt ACK alone does not unlock; late deltas/invalid status do not alter output or unlock;
  // validated interrupted terminal unlocks cleanly without duplicate local terminal.
  {
    let turnNum = 0;
    const { bridge, mock, events } = await setupReadyBridge({
      limits: { maxAssistantChars: 2, interruptTimeoutMs: 200 },
      onWrite(frame, ctx) {
        if (frame.method === 'thread/start') {
          ctx.send({ id: frame.id, result: makeThreadResponse('thr_ol_1') });
        } else if (frame.method === 'turn/start') {
          turnNum += 1;
          ctx.send({ id: frame.id, result: { turn: makeTurn(`nat_ol_${turnNum}`, 'inProgress') } });
        } else if (frame.method === 'turn/interrupt') {
          ctx.send({ id: frame.id, result: {} });
        }
      },
    });

    await bridge.startSession({ sessionId: 's_ol_1' });
    const subA = await bridge.submitTurn({ sessionId: 's_ol_1', turnId: 'a', text: 'one' });
    mock.send({
      method: 'item/agentMessage/delta',
      params: { threadId: 'thr_ol_1', turnId: 'nat_ol_1', itemId: 'i1', delta: 'long' },
    });
    const resA = await subA.completion;
    assert.equal(resA.status, 'error');
    assert.equal(resA.outcome, 'output_limit_exceeded');
    assert.equal(resA.assistant_text, 'lo');
    assert.equal(resA.cancellation_unknown, true);
    assert.equal(bridge.getSession('s_ol_1').active_turn_id, 'a');
    assert.equal(bridge.getSession('s_ol_1').thread_uncertain, true);

    // Next turn cannot dispatch before confirmed native termination, even after interrupt ACK.
    await assert.rejects(
      () => bridge.submitTurn({ sessionId: 's_ol_1', turnId: 'b', text: 'two' }),
      (err) => err.code === 'turn_conflict' && err.statusCode === 409,
    );
    assert.equal(mock.written.filter((f) => f.method === 'turn/start').length, 1);
    assert.equal(mock.written.filter((f) => f.method === 'turn/interrupt').length, 1);

    // Late deltas and non-terminal completion must not grow output or unlock.
    mock.send({
      method: 'item/agentMessage/delta',
      params: { threadId: 'thr_ol_1', turnId: 'nat_ol_1', itemId: 'i1', delta: 'EXTRA' },
    });
    mock.send({
      method: 'turn/completed',
      params: { threadId: 'thr_ol_1', turn: makeTurn('nat_ol_1', 'inProgress') },
    });
    assert.equal(bridge.getTurn('s_ol_1', 'a').assistant_text, 'lo');
    assert.equal(events.filter((e) => e.type === 'message.delta').length, 1);
    assert.equal(bridge.getSession('s_ol_1').active_turn_id, 'a');
    assert.equal(bridge.getSession('s_ol_1').thread_uncertain, true);

    // Authoritative interrupted terminal reconciles and unlocks without duplicate local terminal.
    mock.send({
      method: 'turn/completed',
      params: { threadId: 'thr_ol_1', turn: makeTurn('nat_ol_1', 'interrupted') },
    });
    // Duplicate completion after unlock is suppressed.
    mock.send({
      method: 'turn/completed',
      params: { threadId: 'thr_ol_1', turn: makeTurn('nat_ol_1', 'interrupted') },
    });

    assert.equal(bridge.getSession('s_ol_1').active_turn_id, null);
    assert.equal(bridge.getSession('s_ol_1').thread_uncertain, false);
    assert.equal(bridge.getTurn('s_ol_1', 'a').assistant_text, 'lo');
    assert.equal(events.filter((e) => e.type === 'turn.error').length, 1);
    assert.equal(events.filter((e) => e.type === 'turn.cancelled').length, 0);
    assert.equal(events.filter((e) => e.type === 'turn.completed').length, 0);
    assert.equal(events.filter((e) => e.type === 'codex.turn_reconciled').length, 1);

    const cancelInfo = await bridge.interruptTurn({ sessionId: 's_ol_1', turnId: 'a' });
    assert.equal(cancelInfo.uncertain, false);
    assert.equal(cancelInfo.cancellation_unknown, false);
    assert.equal(cancelInfo.native_status, 'interrupted');
    assert.equal(cancelInfo.cancelled, true);

    const subB = await bridge.submitTurn({ sessionId: 's_ol_1', turnId: 'b', text: 'two' });
    assert.equal(mock.written.filter((f) => f.method === 'turn/start').length, 2);
    mock.send({
      method: 'item/agentMessage/delta',
      params: { threadId: 'thr_ol_1', turnId: 'nat_ol_2', itemId: 'i2', delta: 'ok' },
    });
    mock.send({
      method: 'turn/completed',
      params: { threadId: 'thr_ol_1', turn: makeTurn('nat_ol_2', 'completed') },
    });
    const resB = await subB.completion;
    assert.equal(resB.status, 'completed');
    assert.equal(resB.assistant_text, 'ok');
    bridge.dispose();
  }

  // Case 2: Validated completed and failed native terminals also reconcile and unlock.
  for (const terminalStatus of ['completed', 'failed']) {
    let turnNum = 0;
    const { bridge, mock, events } = await setupReadyBridge({
      limits: { maxAssistantChars: 3, interruptTimeoutMs: 200 },
      onWrite(frame, ctx) {
        if (frame.method === 'thread/start') {
          ctx.send({ id: frame.id, result: makeThreadResponse(`thr_ol_${terminalStatus}`) });
        } else if (frame.method === 'turn/start') {
          turnNum += 1;
          ctx.send({ id: frame.id, result: { turn: makeTurn(`nat_${terminalStatus}_${turnNum}`, 'inProgress') } });
        } else if (frame.method === 'turn/interrupt') {
          ctx.send({ id: frame.id, result: {} });
        }
      },
    });

    await bridge.startSession({ sessionId: 's_ol_term' });
    const subA = await bridge.submitTurn({ sessionId: 's_ol_term', turnId: 'a', text: 'one' });
    mock.send({
      method: 'item/agentMessage/delta',
      params: { threadId: `thr_ol_${terminalStatus}`, turnId: `nat_${terminalStatus}_1`, itemId: 'i1', delta: 'abcdef' },
    });
    const resA = await subA.completion;
    assert.equal(resA.status, 'error');
    assert.equal(resA.outcome, 'output_limit_exceeded');
    assert.equal(resA.assistant_text, 'abc');
    assert.equal(bridge.getSession('s_ol_term').thread_uncertain, true);

    mock.send({
      method: 'turn/completed',
      params: {
        threadId: `thr_ol_${terminalStatus}`,
        turn: makeTurn(`nat_${terminalStatus}_1`, terminalStatus, terminalStatus === 'failed' ? { codexErrorInfo: 'internalServerError' } : null),
      },
    });
    assert.equal(bridge.getSession('s_ol_term').active_turn_id, null);
    assert.equal(bridge.getSession('s_ol_term').thread_uncertain, false);
    assert.equal(events.filter((e) => e.type === 'turn.error').length, 1);
    assert.equal(events.filter((e) => e.type === 'turn.completed').length, 0);
    assert.equal(events.filter((e) => e.type === 'codex.turn_reconciled').length, 1);

    await bridge.submitTurn({ sessionId: 's_ol_term', turnId: 'b', text: 'two' });
    assert.equal(mock.written.filter((f) => f.method === 'turn/start').length, 2);
    bridge.dispose();
  }

  // Case 3: Failed interrupt RPC retains uncertain lock and surfaces codex.interrupt_unconfirmed.
  {
    const { bridge, mock, events } = await setupReadyBridge({
      limits: { maxAssistantChars: 2, interruptTimeoutMs: 200 },
      onWrite(frame, ctx) {
        if (frame.method === 'thread/start') {
          ctx.send({ id: frame.id, result: makeThreadResponse('thr_ol_fail') });
        } else if (frame.method === 'turn/start') {
          ctx.send({ id: frame.id, result: { turn: makeTurn('nat_ol_fail', 'inProgress') } });
        } else if (frame.method === 'turn/interrupt') {
          ctx.send({ id: frame.id, error: { code: -32603, message: 'cannot interrupt' } });
        }
      },
    });

    await bridge.startSession({ sessionId: 's_ol_fail' });
    const subA = await bridge.submitTurn({ sessionId: 's_ol_fail', turnId: 'a_fail', text: 'one' });
    mock.send({
      method: 'item/agentMessage/delta',
      params: { threadId: 'thr_ol_fail', turnId: 'nat_ol_fail', itemId: 'i1', delta: 'long' },
    });
    await subA.completion;
    const cancelRes = await bridge.interruptTurn({ sessionId: 's_ol_fail', turnId: 'a_fail' });
    assert.equal(cancelRes.status, 'unknown');
    assert.equal(cancelRes.uncertain, true);
    assert.equal(cancelRes.cancellation_unknown, true);
    assert.equal(cancelRes.acked, false);
    assert.equal(bridge.getSession('s_ol_fail').active_turn_id, 'a_fail');
    assert.equal(bridge.getSession('s_ol_fail').thread_uncertain, true);
    const unconfirmed = events.find((e) => e.type === 'codex.interrupt_unconfirmed');
    assert.ok(unconfirmed);
    assert.equal(unconfirmed.data.reason, 'interrupt_failed');
    await assert.rejects(
      () => bridge.submitTurn({ sessionId: 's_ol_fail', turnId: 'b_fail', text: 'two' }),
      (err) => err.code === 'turn_conflict' && err.statusCode === 409,
    );
    assert.equal(mock.written.filter((f) => f.method === 'turn/start').length, 1);
    bridge.dispose();
  }

  // Case 4: Interrupt ACK timeout (no native terminal) retains uncertain lock and surfaces timeout.
  {
    const { bridge, mock, events } = await setupReadyBridge({
      limits: { maxAssistantChars: 2, interruptTimeoutMs: 40 },
      onWrite(frame, ctx) {
        if (frame.method === 'thread/start') {
          ctx.send({ id: frame.id, result: makeThreadResponse('thr_ol_to') });
        } else if (frame.method === 'turn/start') {
          ctx.send({ id: frame.id, result: { turn: makeTurn('nat_ol_to', 'inProgress') } });
        } else if (frame.method === 'turn/interrupt') {
          ctx.send({ id: frame.id, result: {} });
        }
      },
    });

    await bridge.startSession({ sessionId: 's_ol_to' });
    const subA = await bridge.submitTurn({ sessionId: 's_ol_to', turnId: 'a_to', text: 'one' });
    mock.send({
      method: 'item/agentMessage/delta',
      params: { threadId: 'thr_ol_to', turnId: 'nat_ol_to', itemId: 'i1', delta: 'long' },
    });
    await subA.completion;
    const cancelRes = await withDeadlineWait(
      bridge.interruptTurn({ sessionId: 's_ol_to', turnId: 'a_to' }),
      1000,
    );
    assert.equal(cancelRes.status, 'unknown');
    assert.equal(cancelRes.uncertain, true);
    assert.equal(cancelRes.cancellation_unknown, true);
    assert.equal(cancelRes.acked, true);
    assert.equal(bridge.getSession('s_ol_to').active_turn_id, 'a_to');
    assert.equal(bridge.getSession('s_ol_to').thread_uncertain, true);
    const unconfirmed = events.find((e) => e.type === 'codex.interrupt_unconfirmed');
    assert.ok(unconfirmed);
    assert.equal(unconfirmed.data.reason, 'terminal_timeout');
    await assert.rejects(
      () => bridge.submitTurn({ sessionId: 's_ol_to', turnId: 'b_to', text: 'two' }),
      (err) => err.code === 'turn_conflict' && err.statusCode === 409,
    );
    assert.equal(mock.written.filter((f) => f.method === 'turn/start').length, 1);
    bridge.dispose();
  }

  // Case 5: Transport exit before native terminal retains uncertain lock.
  {
    const { bridge, mock } = await setupReadyBridge({
      limits: { maxAssistantChars: 2, interruptTimeoutMs: 200 },
      onWrite(frame, ctx) {
        if (frame.method === 'thread/start') {
          ctx.send({ id: frame.id, result: makeThreadResponse('thr_ol_exit') });
        } else if (frame.method === 'turn/start') {
          ctx.send({ id: frame.id, result: { turn: makeTurn('nat_ol_exit', 'inProgress') } });
        }
      },
    });

    await bridge.startSession({ sessionId: 's_ol_exit' });
    const subA = await bridge.submitTurn({ sessionId: 's_ol_exit', turnId: 'a_exit', text: 'one' });
    mock.send({
      method: 'item/agentMessage/delta',
      params: { threadId: 'thr_ol_exit', turnId: 'nat_ol_exit', itemId: 'i1', delta: 'long' },
    });
    await subA.completion;
    mock.transport.emit('exit', 1, null);
    const cancelRes = await bridge.interruptTurn({ sessionId: 's_ol_exit', turnId: 'a_exit' });
    assert.equal(cancelRes.status, 'unknown');
    assert.equal(cancelRes.uncertain, true);
    assert.equal(cancelRes.cancellation_unknown, true);
    assert.equal(bridge.getSession('s_ol_exit').active_turn_id, 'a_exit');
    assert.equal(bridge.getSession('s_ol_exit').thread_uncertain, true);
  }
});

test('ordinary interrupt ACK failure and confirmation timeout reconcile on matching terminal variants', async () => {
  const scenarios = [
    { name: 'ack_error', expectedReason: 'interrupt_failed', expectedAcked: false },
    { name: 'interrupt_timeout', expectedReason: 'interrupt_timeout', expectedAcked: false },
    { name: 'terminal_timeout', expectedReason: 'terminal_timeout', expectedAcked: true },
  ];
  const terminalVariants = [
    { nativeStatus: 'interrupted', withDelta: false, expectedStatus: 'cancelled', expectedOutcome: 'cancelled' },
    { nativeStatus: 'completed', withDelta: true, expectedStatus: 'completed', expectedOutcome: 'completed' },
    { nativeStatus: 'completed', withDelta: false, expectedStatus: 'error', expectedOutcome: 'empty_output' },
    { nativeStatus: 'failed', withDelta: false, expectedStatus: 'error', expectedOutcome: null },
  ];

  for (const scenario of scenarios) {
    for (const variant of terminalVariants) {
      let turnNum = 0;
      const threadId = `thr_${scenario.name}_${variant.nativeStatus}_${variant.withDelta ? 'd' : 'e'}`;
      const { bridge, mock, events } = await setupReadyBridge({
        limits: { interruptTimeoutMs: scenario.name === 'ack_error' ? 200 : 35 },
        onWrite(frame, ctx) {
          if (frame.method === 'thread/start') {
            ctx.send({ id: frame.id, result: makeThreadResponse(threadId) });
          } else if (frame.method === 'turn/start') {
            turnNum += 1;
            ctx.send({ id: frame.id, result: { turn: makeTurn(`nat_${turnNum}`, 'inProgress') } });
          } else if (frame.method === 'turn/interrupt') {
            if (scenario.name === 'ack_error') {
              ctx.send({ id: frame.id, error: { code: -32603, message: 'synthetic interrupt error' } });
            } else if (scenario.name === 'terminal_timeout') {
              ctx.send({ id: frame.id, result: {} });
            }
            // For interrupt_timeout: intentionally drop ACK and terminal.
          }
        },
      });

      await bridge.startSession({ sessionId: 's_rec' });
      const subA = await bridge.submitTurn({ sessionId: 's_rec', turnId: 'a', text: 'first' });

      const cancelRes = await withDeadlineWait(
        bridge.interruptTurn({ sessionId: 's_rec', turnId: 'a' }),
        1000,
      );
      assert.equal(cancelRes.status, 'unknown');
      assert.equal(cancelRes.cancelled, false);
      assert.equal(cancelRes.acked, scenario.expectedAcked);
      assert.equal(cancelRes.cancellation_unknown, true);

      // Before matching authoritative terminal, session and global occupancy stay locked.
      const lockedSess = bridge.getSession('s_rec');
      assert.equal(lockedSess.active_turn_id, 'a');
      assert.equal(lockedSess.thread_uncertain, true);
      assert.equal(lockedSess.uncertainty_reason, scenario.expectedReason);
      assert.deepEqual(bridge.hasActiveOrUncertainOccupancy(), {
        occupied: true,
        active_sessions: 1,
        uncertain_sessions: 1,
        pending_starts: 0,
      });
      assert.equal(bridge.releaseSession('s_rec').released, false);
      assert.equal(bridge.pruneIdleSessions(1), 0);
      await assert.rejects(
        () => bridge.submitTurn({ sessionId: 's_rec', turnId: 'b_early', text: 'blocked' }),
        (err) => err.code === 'turn_conflict' && err.statusCode === 409,
      );

      // Mismatched native turn ID must NOT clear cancel uncertainty.
      mock.send({
        method: 'turn/completed',
        params: { threadId, turn: makeTurn('nat_wrong', variant.nativeStatus) },
      });
      assert.equal(bridge.getSession('s_rec').thread_uncertain, true);
      assert.equal(bridge.getSession('s_rec').uncertainty_reason, scenario.expectedReason);

      if (variant.withDelta) {
        mock.send({
          method: 'item/agentMessage/delta',
          params: { threadId, turnId: 'nat_1', itemId: 'm1', delta: 'late-ok' },
        });
      }
      mock.send({
        method: 'turn/completed',
        params: {
          threadId,
          turn: makeTurn(
            'nat_1',
            variant.nativeStatus,
            variant.nativeStatus === 'failed' ? { codexErrorInfo: 'internalServerError' } : null,
          ),
        },
      });
      // Duplicate terminal after reconciliation must be suppressed.
      mock.send({
        method: 'turn/completed',
        params: { threadId, turn: makeTurn('nat_1', variant.nativeStatus) },
      });

      const resA = await subA.completion;
      assert.equal(resA.status, variant.expectedStatus);
      if (variant.expectedOutcome !== null) {
        assert.equal(resA.outcome, variant.expectedOutcome);
      }
      assert.equal(resA.uncertain, false);
      assert.equal(resA.cancellation_unknown, false);

      const clearedSess = bridge.getSession('s_rec');
      assert.equal(clearedSess.active_turn_id, null);
      assert.equal(clearedSess.thread_uncertain, false);
      assert.equal(clearedSess.uncertainty_reason, null);
      assert.deepEqual(bridge.hasActiveOrUncertainOccupancy(), {
        occupied: false,
        active_sessions: 0,
        uncertain_sessions: 0,
        pending_starts: 0,
      });
      assert.equal(events.filter((e) => e.type === 'codex.turn_reconciled').length, 1);

      const afterCancelInfo = await bridge.interruptTurn({ sessionId: 's_rec', turnId: 'a' });
      assert.equal(afterCancelInfo.already_terminal, true);
      assert.equal(afterCancelInfo.uncertain, false);
      assert.equal(afterCancelInfo.cancellation_unknown, false);

      // Next turn dispatches cleanly on the same native thread after confirmation.
      const subB = await bridge.submitTurn({ sessionId: 's_rec', turnId: 'b', text: 'second' });
      assert.equal(mock.written.filter((f) => f.method === 'turn/start').length, 2);
      mock.send({
        method: 'item/agentMessage/delta',
        params: { threadId, turnId: 'nat_2', itemId: 'm2', delta: 'next-ok' },
      });
      mock.send({
        method: 'turn/completed',
        params: { threadId, turn: makeTurn('nat_2', 'completed') },
      });
      const resB = await subB.completion;
      assert.equal(resB.status, 'completed');
      assert.equal(resB.assistant_text, 'next-ok');

      bridge.dispose();
    }
  }
});

test('non-terminal, process-loss, unknown-submit, timeout, and cross-session locks are never cleared by late terminals', async () => {
  // Invalid/non-terminal turn/completed after interrupt ACK failure stays locked.
  {
    const { bridge, mock } = await setupReadyBridge({
      limits: { interruptTimeoutMs: 200 },
      onWrite(frame, ctx) {
        if (frame.method === 'thread/start') {
          ctx.send({ id: frame.id, result: makeThreadResponse('thr_nc_invalid') });
        } else if (frame.method === 'turn/start') {
          ctx.send({ id: frame.id, result: { turn: makeTurn('nat_nc_1', 'inProgress') } });
        } else if (frame.method === 'turn/interrupt') {
          ctx.send({ id: frame.id, error: { code: -32603, message: 'boom' } });
        }
      },
    });
    await bridge.startSession({ sessionId: 's_nc_inv' });
    const sub = await bridge.submitTurn({ sessionId: 's_nc_inv', turnId: 'a', text: 'x' });
    await bridge.interruptTurn({ sessionId: 's_nc_inv', turnId: 'a' });
    mock.send({
      method: 'turn/completed',
      params: { threadId: 'thr_nc_invalid', turn: makeTurn('nat_nc_1', 'inProgress') },
    });
    await sub.completion;
    assert.equal(bridge.getSession('s_nc_inv').thread_uncertain, true);
    assert.equal(bridge.getSession('s_nc_inv').uncertainty_reason, 'interrupt_failed');
    await assert.rejects(
      () => bridge.submitTurn({ sessionId: 's_nc_inv', turnId: 'b', text: 'y' }),
      (err) => err.code === 'turn_conflict',
    );
    bridge.dispose();
  }

  // Non-terminal error notification (willRetry: false) does NOT clear cancel uncertainty.
  {
    const { bridge, mock } = await setupReadyBridge({
      limits: { interruptTimeoutMs: 200 },
      onWrite(frame, ctx) {
        if (frame.method === 'thread/start') {
          ctx.send({ id: frame.id, result: makeThreadResponse('thr_nc_err') });
        } else if (frame.method === 'turn/start') {
          ctx.send({ id: frame.id, result: { turn: makeTurn('nat_nc_err', 'inProgress') } });
        } else if (frame.method === 'turn/interrupt') {
          ctx.send({ id: frame.id, error: { code: -32603, message: 'boom' } });
        }
      },
    });
    await bridge.startSession({ sessionId: 's_nc_err' });
    const sub = await bridge.submitTurn({ sessionId: 's_nc_err', turnId: 'a', text: 'x' });
    await bridge.interruptTurn({ sessionId: 's_nc_err', turnId: 'a' });
    mock.send({
      method: 'error',
      params: {
        threadId: 'thr_nc_err',
        turnId: 'nat_nc_err',
        willRetry: false,
        error: { codexErrorInfo: 'internalServerError' },
      },
    });
    await sub.completion;
    assert.equal(bridge.getSession('s_nc_err').thread_uncertain, true);
    assert.equal(bridge.getSession('s_nc_err').uncertainty_reason, 'interrupt_failed');
    bridge.dispose();
  }

  // Process loss after interrupt ACK failure escalates lock and cannot be cleared.
  {
    const { bridge, mock } = await setupReadyBridge({
      limits: { interruptTimeoutMs: 200 },
      onWrite(frame, ctx) {
        if (frame.method === 'thread/start') {
          ctx.send({ id: frame.id, result: makeThreadResponse('thr_nc_exit') });
        } else if (frame.method === 'turn/start') {
          ctx.send({ id: frame.id, result: { turn: makeTurn('nat_nc_exit', 'inProgress') } });
        } else if (frame.method === 'turn/interrupt') {
          ctx.send({ id: frame.id, error: { code: -32603, message: 'boom' } });
        }
      },
    });
    await bridge.startSession({ sessionId: 's_nc_exit' });
    await bridge.submitTurn({ sessionId: 's_nc_exit', turnId: 'a', text: 'x' });
    await bridge.interruptTurn({ sessionId: 's_nc_exit', turnId: 'a' });
    mock.transport.emit('exit', 1, null);
    const closedInfo = await bridge.whenClosed;
    assert.equal(closedInfo.closed, true);
    assert.equal(closedInfo.reason, 'process_exit');
    assert.equal(bridge.getSession('s_nc_exit').thread_uncertain, true);
    assert.equal(bridge.getSession('s_nc_exit').uncertainty_reason, 'process_exit');
  }

  // Turn idle timeout escalates ordinary cancel uncertainty to non-clearable timeout_idle.
  {
    const { bridge, mock } = await setupReadyBridge({
      limits: { interruptTimeoutMs: 200, turnIdleTimeoutMs: 35, turnTimeoutMs: 500 },
      onWrite(frame, ctx) {
        if (frame.method === 'thread/start') {
          ctx.send({ id: frame.id, result: makeThreadResponse('thr_nc_idle') });
        } else if (frame.method === 'turn/start') {
          ctx.send({ id: frame.id, result: { turn: makeTurn('nat_nc_idle', 'inProgress') } });
        } else if (frame.method === 'turn/interrupt') {
          ctx.send({ id: frame.id, error: { code: -32603, message: 'boom' } });
        }
      },
    });
    await bridge.startSession({ sessionId: 's_nc_idle' });
    const sub = await bridge.submitTurn({ sessionId: 's_nc_idle', turnId: 'a', text: 'x' });
    await bridge.interruptTurn({ sessionId: 's_nc_idle', turnId: 'a' });
    const res = await withDeadlineWait(sub.completion, 1000);
    assert.equal(res.status, 'uncertain');
    assert.equal(bridge.getSession('s_nc_idle').uncertainty_reason, 'timeout_idle');
    mock.send({
      method: 'turn/completed',
      params: { threadId: 'thr_nc_idle', turn: makeTurn('nat_nc_idle', 'interrupted') },
    });
    assert.equal(bridge.getSession('s_nc_idle').thread_uncertain, true);
    assert.equal(bridge.getSession('s_nc_idle').uncertainty_reason, 'timeout_idle');
    bridge.dispose();
  }

  // Cross-session isolation: clearing s1 cancel uncertainty never clears s2 unknown-submit lock.
  {
    const { bridge, mock } = await setupReadyBridge({
      limits: { requestTimeoutMs: 35, interruptTimeoutMs: 200, turnIdleTimeoutMs: 500, turnTimeoutMs: 500 },
      onWrite(frame, ctx) {
        if (frame.method === 'thread/start') {
          const id = mock.written.filter((f) => f.method === 'thread/start').length;
          ctx.send({ id: frame.id, result: makeThreadResponse(`thr_iso_${id}`) });
        } else if (frame.method === 'turn/start') {
          if (frame.params.threadId === 'thr_iso_1') {
            ctx.send({ id: frame.id, result: { turn: makeTurn('nat_iso_1', 'inProgress') } });
          }
          // thr_iso_2 intentionally drops turn/start ACK to trigger submit_timeout.
        } else if (frame.method === 'turn/interrupt') {
          ctx.send({ id: frame.id, error: { code: -32603, message: 'boom' } });
        }
      },
    });
    await bridge.startSession({ sessionId: 's1' });
    await bridge.startSession({ sessionId: 's2' });
    const sub1 = await bridge.submitTurn({ sessionId: 's1', turnId: 't1', text: 'cancel-me' });
    await bridge.interruptTurn({ sessionId: 's1', turnId: 't1' });
    const sub2 = await withDeadlineWait(
      bridge.submitTurn({ sessionId: 's2', turnId: 't2', text: 'lost-submit' }),
      1000,
    );
    assert.equal(sub2.turn.status, 'uncertain');
    assert.equal(bridge.getSession('s2').uncertainty_reason, 'submit_timeout');

    mock.send({
      method: 'turn/completed',
      params: { threadId: 'thr_iso_1', turn: makeTurn('nat_iso_1', 'interrupted') },
    });
    await sub1.completion;
    assert.equal(bridge.getSession('s1').thread_uncertain, false);
    assert.equal(bridge.getSession('s2').thread_uncertain, true);
    assert.equal(bridge.getSession('s2').uncertainty_reason, 'submit_timeout');
    assert.equal(bridge.hasActiveOrUncertainOccupancy().uncertain_sessions, 1);
    assert.equal(bridge.releaseSession('s2').released, false);
    bridge.dispose();
  }

  // whenClosed resolves once with fatal framing/stdout_end reasons.
  for (const fault of [
    { emit: (m) => m.sendRaw(Buffer.from('not-json\n', 'utf8')), expectedReason: 'malformed_json' },
    { emit: (m) => m.sendRaw(Buffer.from(`${'x'.repeat(1024)}\n`, 'utf8')), expectedReason: 'oversize_frame' },
    { emit: (m) => m.stdout.emit('end'), expectedReason: 'stdout_end' },
  ]) {
    const { bridge, mock } = await setupReadyBridge({ limits: { maxLineBytes: 512 } });
    fault.emit(mock);
    const info = await withDeadlineWait(bridge.whenClosed, 1000);
    assert.equal(info.closed, true);
    assert.equal(info.reason, fault.expectedReason);
    assert.equal(bridge.closed, true);
    bridge.dispose();
    const infoAgain = await bridge.whenClosed;
    assert.deepEqual(infoAgain, info);
  }
});
