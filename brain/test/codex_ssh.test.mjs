import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { test } from 'node:test';

import { createCodexStdioBridge } from '../src/codex/bridge.mjs';
import {
  buildRemoteCodexCommand,
  buildSshArgs,
  createCodexSshTransport,
  FIXED_SSH_ARGS,
  REMOTE_CODEX_BINARY,
  REMOTE_PID_MARKER,
  shellQuotePosix,
  SSH_BINARY,
  validateRemoteCwd,
  validateSshTarget,
} from '../src/codex/ssh_transport.mjs';
import { createCodexSshProvider } from '../src/codex_ssh_provider.mjs';
import { loadConfig } from '../src/config.mjs';
import { createBrainServer } from '../src/http_server.mjs';

function createFakeSshChild({
  pid = 4242,
  onWrite = () => {},
  onStdinEnd = null,
  onKill = null,
} = {}) {
  const child = new EventEmitter();
  child.pid = pid;
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const written = [];
  const signals = [];
  let stdinEnded = false;
  let spawnCalls = 0;

  const stdin = new EventEmitter();
  stdin.destroyed = false;
  stdin.writableEnded = false;
  stdin.write = (chunk) => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    const parsed = JSON.parse(text.trim());
    written.push(parsed);
    onWrite(parsed, api);
    return true;
  };
  stdin.end = () => {
    if (stdinEnded) {
      return;
    }
    stdinEnded = true;
    stdin.writableEnded = true;
    if (typeof onStdinEnd === 'function') {
      onStdinEnd(api);
    }
  };

  child.stdin = stdin;
  child.stdout = stdout;
  child.stderr = stderr;
  child.kill = (sig) => {
    signals.push(sig);
    if (typeof onKill === 'function') {
      onKill(sig, api);
    }
    return true;
  };

  const api = {
    child,
    stdout,
    stderr,
    stdin,
    written,
    signals,
    get stdinEnded() {
      return stdinEnded;
    },
    get spawnCalls() {
      return spawnCalls;
    },
    markSpawned() {
      spawnCalls += 1;
    },
    sendJson(frame) {
      stdout.emit('data', Buffer.from(`${JSON.stringify(frame)}\n`, 'utf8'));
    },
    sendStderr(text) {
      stderr.emit('data', Buffer.from(text, 'utf8'));
    },
    exit(code = 0, signal = null) {
      child.emit('exit', code, signal);
      child.emit('close', code, signal);
    },
  };

  return api;
}

function makeThreadResponse(threadId, cwd = '/srv/example/workspace') {
  return {
    approvalPolicy: 'on-request',
    approvalsReviewer: 'user',
    cwd,
    model: 'gpt-5-codex',
    modelProvider: 'openai',
    sandbox: { type: 'readOnly', networkAccess: false },
    thread: {
      id: threadId,
      cliVersion: '0.178.0',
      createdAt: 1734600000,
      cwd,
      ephemeral: true,
      modelProvider: 'openai',
      preview: '',
      projectId: null,
      sessionId: 'native_sess_test',
      source: 'appServer',
      status: { type: 'idle' },
      turns: [],
      updatedAt: 1734600000,
    },
  };
}

function makeTurn(id, status = 'inProgress', error = null) {
  return { id, items: [], status, error };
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
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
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

function openSse(baseUrl, path, headers = {}) {
  const url = new URL(path, baseUrl);
  let req;
  const events = [];
  const waiters = [];
  let ended = false;
  let statusCode = null;

  const ready = new Promise((resolve, reject) => {
    req = http.request(url, { method: 'GET', headers }, (res) => {
      statusCode = res.statusCode;
      let buffer = '';
      res.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        let idx = buffer.indexOf('\n\n');
        while (idx !== -1) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          for (const frame of parseSseFrames(`${block}\n\n`)) {
            events.push(frame);
            while (waiters.length > 0) {
              waiters.shift()();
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
      resolve({ statusCode });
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
    abort() {
      ended = true;
      req.destroy();
    },
    async waitForCount(count, timeoutMs = 1500) {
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
    async waitForEnd(timeoutMs = 1500) {
      const deadline = Date.now() + timeoutMs;
      while (!ended) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error('Timed out waiting for SSE end');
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

async function startBrain(options) {
  const brain = createBrainServer(options);
  await new Promise((resolve) => brain.server.listen(0, '127.0.0.1', resolve));
  const addr = brain.server.address();
  return {
    ...brain,
    baseUrl: `http://127.0.0.1:${addr.port}`,
  };
}

test('default no-env config stays unconfigured, Ollama stays intact, and codex-ssh requires explicit env vars', () => {
  const empty = loadConfig({});
  assert.equal(empty.providerType, 'unconfigured');
  assert.equal(empty.providerConfigured, false);
  assert.equal(empty.codexSshTarget, null);
  assert.equal(empty.codexRemoteCwd, null);

  // Presence of SSH env vars alone does NOT activate codex-ssh without BRAIN_PROVIDER=codex-ssh.
  const withoutFlag = loadConfig({
    CODEX_SSH_TARGET: 'operator@host.example',
    CODEX_REMOTE_CWD: '/srv/example/project',
  });
  assert.equal(withoutFlag.providerType, 'unconfigured');
  assert.equal(withoutFlag.providerConfigured, false);

  // Existing Ollama env behavior untouched.
  const ollama = loadConfig({
    OLLAMA_BASE_URL: 'http://127.0.0.1:11434',
    OLLAMA_MODEL: 'example-model',
  });
  assert.equal(ollama.providerType, 'ollama');
  assert.equal(ollama.providerConfigured, true);

  // BRAIN_PROVIDER=codex-ssh requires BOTH target and remote cwd.
  assert.throws(
    () => loadConfig({ BRAIN_PROVIDER: 'codex-ssh' }),
    (err) => err.code === 'invalid_config',
  );
  assert.throws(
    () => loadConfig({ BRAIN_PROVIDER: 'codex-ssh', CODEX_SSH_TARGET: 'operator@host.example' }),
    (err) => err.code === 'invalid_config',
  );
  assert.throws(
    () => loadConfig({ BRAIN_PROVIDER: 'codex-ssh', CODEX_REMOTE_CWD: '/srv/example/project' }),
    (err) => err.code === 'invalid_config',
  );
  assert.throws(
    () => loadConfig({ BRAIN_PROVIDER: 'unknown-provider' }),
    (err) => err.code === 'invalid_config',
  );

  const codex = loadConfig({
    BRAIN_PROVIDER: 'codex-ssh',
    CODEX_SSH_TARGET: 'operator@192.0.2.10',
    CODEX_REMOTE_CWD: '/srv/example/project',
  });
  assert.equal(codex.providerType, 'codex-ssh');
  assert.equal(codex.providerConfigured, true);
  assert.equal(codex.codexSshTarget, 'operator@192.0.2.10');
  assert.equal(codex.codexRemoteCwd, '/srv/example/project');
  assert.equal(codex.ollamaBaseUrl, null);
  assert.equal(codex.ollamaModel, null);
});

test('fixed SSH argv, POSIX quoting, validation, and stderr PID marker isolation', () => {
  const trickyCwd = "/srv/example/it's $HOME; $(id) dir";
  assert.equal(shellQuotePosix(trickyCwd), "'/srv/example/it'\\''s $HOME; $(id) dir'");

  const remoteCmd = buildRemoteCodexCommand(trickyCwd);
  assert.equal(
    remoteCmd,
    "cd '/srv/example/it'\\''s $HOME; $(id) dir' && " +
    `printf '${REMOTE_PID_MARKER}%s\\n' "$$" >&2 && ` +
    `exec env PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin ${REMOTE_CODEX_BINARY} app-server --listen stdio://`,
  );

  const args = buildSshArgs({
    target: 'operator@host.example',
    remoteCwd: trickyCwd,
  });
  assert.deepEqual(args, [
    ...FIXED_SSH_ARGS,
    '--',
    'operator@host.example',
    remoteCmd,
  ]);
  assert.equal(args.includes('-n'), false);
  assert.equal(args.includes('-t'), false);
  assert.equal(args.includes('-tt'), false);

  // Reject unsafe targets and non-absolute / control-char cwds.
  for (const badTarget of ['', '-oProxyCommand=id', 'user@host;id', 'user host', 'user@host\n']) {
    assert.throws(() => validateSshTarget(badTarget), (err) => err.code === 'invalid_config');
  }
  for (const badCwd of ['', 'relative/path', '/bad\npath', '/bad\0path']) {
    assert.throws(() => validateRemoteCwd(badCwd), (err) => err.code === 'invalid_config');
  }

  // Spawn invocation uses fixed /usr/bin/ssh with shell: false and parses only PID marker.
  let capturedSpawn = null;
  const fake = createFakeSshChild({ pid: 5100 });
  const pidUpdates = [];
  const transport = createCodexSshTransport({
    target: 'operator@host.example',
    remoteCwd: '/srv/example/dir',
    onPid: (info) => pidUpdates.push(info),
    spawnImpl: (binary, argv, options) => {
      capturedSpawn = { binary, argv, options };
      return fake.child;
    },
  });

  assert.equal(capturedSpawn.binary, SSH_BINARY);
  assert.equal(capturedSpawn.options.shell, false);
  assert.deepEqual(capturedSpawn.options.stdio, ['pipe', 'pipe', 'pipe']);
  assert.deepEqual(capturedSpawn.argv, [...args.slice(0, -1), buildRemoteCodexCommand('/srv/example/dir')]);

  // Split marker across chunks; noise and oversized lines before/after must be ignored.
  fake.sendStderr(`${'X'.repeat(600)}\n`);
  fake.sendStderr('SECRET_STDERR_NOISE_DO_NOT_EXPOSE\n');
  fake.sendStderr('VOICE_ASSISTANT_CODEX_');
  fake.sendStderr('LAUNCHER_PID=7777\r\n');
  fake.sendStderr('POST_MARKER_STDERR_SECRET\n');
  // Duplicate marker ignored.
  fake.sendStderr('VOICE_ASSISTANT_CODEX_LAUNCHER_PID=8888\n');

  assert.equal(transport.localPid, 5100);
  assert.equal(transport.remoteLauncherPid, 7777);
  assert.equal(transport.remoteExitProven, false);
  assert.deepEqual(transport.getPids(), {
    localPid: 5100,
    remoteLauncherPid: 7777,
    remoteExitProven: false,
  });
  assert.equal(JSON.stringify(pidUpdates).includes('SECRET_STDERR'), false);
  assert.equal(JSON.stringify(pidUpdates).includes('POST_MARKER'), false);
  fake.exit(0);
});

test('bridge enforces trusted threadSettings and forbids relaxed/extra fields', async () => {
  const fake = createFakeSshChild();
  assert.throws(
    () => createCodexStdioBridge({
      transport: fake.child,
      threadSettings: {
        cwd: '/srv/example',
        sandbox: 'danger-full-access',
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
      },
    }),
    (err) => err.code === 'invalid_config',
  );
  assert.throws(
    () => createCodexStdioBridge({
      transport: fake.child,
      threadSettings: {
        cwd: '/srv/example',
        sandbox: 'read-only',
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
      },
    }),
    (err) => err.code === 'invalid_config',
  );
  assert.throws(
    () => createCodexStdioBridge({
      transport: fake.child,
      threadSettings: {
        cwd: '/srv/example',
        sandbox: 'read-only',
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        extra: true,
      },
    }),
    (err) => err.code === 'invalid_config',
  );

  let threadStartParams = null;
  const fakeOk = createFakeSshChild({
    onWrite(frame, ctx) {
      if (frame.method === 'initialize') {
        ctx.sendJson({ id: frame.id, result: { platformOs: 'macos', userAgent: 'codex-test' } });
      } else if (frame.method === 'thread/start') {
        threadStartParams = frame.params;
        ctx.sendJson({ id: frame.id, result: makeThreadResponse('thr_cfg') });
      }
    },
  });
  const bridge = createCodexStdioBridge({
    transport: fakeOk.child,
    threadSettings: {
      cwd: '/srv/example/operator',
      sandbox: 'read-only',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
    },
  });
  assert.equal('request' in bridge, false);
  assert.equal('sendRaw' in bridge, false);
  await bridge.initialize();
  await bridge.startSession({ sessionId: 'sess_cfg' });
  assert.deepEqual(threadStartParams, {
    cwd: '/srv/example/operator',
    sandbox: 'read-only',
    approvalPolicy: 'on-request',
    approvalsReviewer: 'user',
  });
  bridge.dispose();
});

test('multi-round new-text-only persistent thread and SSE reconnect buffer work end to end', async (t) => {
  let turnSeq = 0;
  let threadStarts = 0;
  let fakeRef = null;
  let secondTurnGate = null;

  const provider = createCodexSshProvider({
    target: 'operator@host.example',
    remoteCwd: '/srv/example/repo',
    createTransport: ({ target, remoteCwd, onPid }) => createCodexSshTransport({
      target,
      remoteCwd,
      onPid,
      spawnImpl: () => {
        fakeRef = createFakeSshChild({
          pid: 6100,
          onWrite(frame, ctx) {
            if (frame.method === 'initialize') {
              ctx.sendStderr(`${REMOTE_PID_MARKER}6200\n`);
              ctx.sendJson({ id: frame.id, result: { platformOs: 'macos', userAgent: 'codex-test' } });
            } else if (frame.method === 'thread/start') {
              threadStarts += 1;
              ctx.sendJson({ id: frame.id, result: makeThreadResponse('thr_multi', remoteCwd) });
            } else if (frame.method === 'turn/start') {
              turnSeq += 1;
              const nativeTurnId = `nat_${turnSeq}`;
              ctx.sendJson({ id: frame.id, result: { turn: makeTurn(nativeTurnId, 'inProgress') } });
              ctx.sendJson({
                method: 'turn/started',
                params: { threadId: 'thr_multi', turn: makeTurn(nativeTurnId, 'inProgress') },
              });
              if (turnSeq === 1) {
                ctx.sendJson({
                  method: 'item/agentMessage/delta',
                  params: { threadId: 'thr_multi', turnId: nativeTurnId, itemId: 'm1', delta: 'First ' },
                });
                ctx.sendJson({
                  method: 'item/agentMessage/delta',
                  params: { threadId: 'thr_multi', turnId: nativeTurnId, itemId: 'm1', delta: 'reply' },
                });
                ctx.sendJson({
                  method: 'turn/completed',
                  params: { threadId: 'thr_multi', turn: makeTurn(nativeTurnId, 'completed') },
                });
              } else {
                ctx.sendJson({
                  method: 'item/agentMessage/delta',
                  params: { threadId: 'thr_multi', turnId: nativeTurnId, itemId: 'm2', delta: 'PartA-' },
                });
                secondTurnGate = () => {
                  ctx.sendJson({
                    method: 'item/agentMessage/delta',
                    params: { threadId: 'thr_multi', turnId: nativeTurnId, itemId: 'm2', delta: 'PartB' },
                  });
                  ctx.sendJson({
                    method: 'turn/completed',
                    params: { threadId: 'thr_multi', turn: makeTurn(nativeTurnId, 'completed') },
                  });
                };
              }
            }
          },
          onStdinEnd(ctx) {
            ctx.exit(0);
          },
        });
        return fakeRef.child;
      },
    }),
  });

  const brain = await startBrain({ provider });
  t.after(() => brain.close());

  const session = JSON.parse(
    (await httpRequest(brain.baseUrl, '/v1/sessions', { method: 'POST', body: '{}' })).text,
  );
  assert.equal(session.provider_configured, true);

  // Caller auth/config passthrough still forbidden.
  const badTurn = await httpRequest(brain.baseUrl, `/v1/sessions/${session.session_id}/turns`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ turn_id: 'bad', text: 'hi', approvalPolicy: 'never' }),
  });
  assert.equal(badTurn.status, 400);
  assert.equal(JSON.parse(badTurn.text).error.code, 'invalid_request');

  // Round 1.
  const r1 = await httpRequest(brain.baseUrl, `/v1/sessions/${session.session_id}/turns`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ turn_id: 't1', text: 'Question one' }),
  });
  assert.equal(r1.status, 202);
  const sse1 = openSse(brain.baseUrl, `/v1/sessions/${session.session_id}/turns/t1/events`);
  await sse1.ready;
  await sse1.waitForEnd();
  assert.deepEqual(
    sse1.events.map((e) => e.event),
    ['turn.started', 'message.delta', 'message.delta', 'turn.completed'],
  );

  // Round 2 with SSE disconnect and Last-Event-ID reconnect.
  const r2 = await httpRequest(brain.baseUrl, `/v1/sessions/${session.session_id}/turns`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ turn_id: 't2', text: 'Question two' }),
  });
  assert.equal(r2.status, 202);

  const firstConn = openSse(
    brain.baseUrl,
    `/v1/sessions/${session.session_id}/turns/t2/events`,
    { 'Last-Event-ID': '4' },
  );
  await firstConn.ready;
  await firstConn.waitForCount(2);
  const cursor = firstConn.events[firstConn.events.length - 1].id;
  firstConn.abort();

  assert.ok(secondTurnGate);
  secondTurnGate();

  const reconnect = openSse(
    brain.baseUrl,
    `/v1/sessions/${session.session_id}/turns/t2/events`,
    { 'Last-Event-ID': String(cursor) },
  );
  await reconnect.ready;
  await reconnect.waitForEnd();
  assert.deepEqual(
    reconnect.events.map((e) => e.event),
    ['message.delta', 'turn.completed'],
  );
  assert.equal(reconnect.events[0].data.data.text, 'PartB');

  // Verify single persistent thread and new-text-only turn/start payloads.
  assert.equal(threadStarts, 1);
  const threadStart = fakeRef.written.find((f) => f.method === 'thread/start');
  assert.deepEqual(threadStart.params, {
    cwd: '/srv/example/repo',
    sandbox: 'read-only',
    approvalPolicy: 'on-request',
    approvalsReviewer: 'user',
  });
  const turnStarts = fakeRef.written.filter((f) => f.method === 'turn/start');
  assert.equal(turnStarts.length, 2);
  assert.deepEqual(turnStarts[0].params, {
    threadId: 'thr_multi',
    input: [{ type: 'text', text: 'Question one' }],
  });
  assert.deepEqual(turnStarts[1].params, {
    threadId: 'thr_multi',
    input: [{ type: 'text', text: 'Question two' }],
  });
  assert.deepEqual(provider.getPids(), {
    localPid: 6100,
    remoteLauncherPid: 6200,
    remoteExitProven: false,
  });
});

test('approval request is never accepted, emits bounded awaiting_approval signal/error, and drops late deltas', async (t) => {
  const operatorLogs = [];
  const approvalSignals = [];
  let fakeRef = null;

  const provider = createCodexSshProvider({
    target: 'operator@host.example',
    remoteCwd: '/srv/example/repo',
    onApproval: (sig) => approvalSignals.push(sig),
    onLog: (entry) => operatorLogs.push(entry),
    createTransport: ({ target, remoteCwd, onPid }) => createCodexSshTransport({
      target,
      remoteCwd,
      onPid,
      spawnImpl: () => {
        fakeRef = createFakeSshChild({
          onWrite(frame, ctx) {
            if (frame.method === 'initialize') {
              ctx.sendJson({ id: frame.id, result: { platformOs: 'macos' } });
            } else if (frame.method === 'thread/start') {
              ctx.sendJson({ id: frame.id, result: makeThreadResponse('thr_app') });
            } else if (frame.method === 'turn/start') {
              ctx.sendJson({ id: frame.id, result: { turn: makeTurn('nat_app', 'inProgress') } });
              ctx.sendJson({
                id: 'srv_approval_1',
                method: 'item/commandExecution/requestApproval',
                params: {
                  threadId: 'thr_app',
                  command: 'SECRET_COMMAND_DO_NOT_LEAK',
                },
              });
              // Late delta after approval request must NOT reach UI.
              ctx.sendJson({
                method: 'item/agentMessage/delta',
                params: { threadId: 'thr_app', turnId: 'nat_app', itemId: 'm1', delta: 'SHOULD_NOT_SHOW' },
              });
            } else if (frame.method === 'turn/interrupt') {
              ctx.sendJson({ id: frame.id, result: {} });
              ctx.sendJson({
                method: 'turn/completed',
                params: { threadId: 'thr_app', turn: makeTurn('nat_app', 'interrupted') },
              });
            }
          },
          onStdinEnd(ctx) {
            ctx.exit(0);
          },
        });
        return fakeRef.child;
      },
    }),
  });

  const brain = await startBrain({ provider, onLog: (e) => operatorLogs.push(e) });
  t.after(() => brain.close());

  const session = JSON.parse(
    (await httpRequest(brain.baseUrl, '/v1/sessions', { method: 'POST', body: '{}' })).text,
  );
  await httpRequest(brain.baseUrl, `/v1/sessions/${session.session_id}/turns`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ turn_id: 'app1', text: 'Run something' }),
  });

  const sse = openSse(brain.baseUrl, `/v1/sessions/${session.session_id}/turns/app1/events`);
  await sse.ready;
  await sse.waitForEnd();

  assert.deepEqual(
    sse.events.map((e) => e.event),
    ['turn.started', 'turn.error'],
  );
  const terminal = sse.events[1].data.data;
  assert.equal(terminal.code, 'awaiting_approval');
  assert.equal(terminal.retryable, false);
  assert.equal(terminal.telemetry.outcome, 'awaiting_approval');

  const denied = fakeRef.written.find((f) => f.id === 'srv_approval_1' && 'error' in f);
  assert.ok(denied);
  assert.equal(denied.error.code, -32001);
  assert.equal(fakeRef.written.some((f) => f.id === 'srv_approval_1' && 'result' in f), false);

  assert.equal(approvalSignals.length, 1);
  assert.equal(approvalSignals[0].event, 'awaiting_approval');
  assert.equal(approvalSignals[0].method, 'item/commandExecution/requestApproval');
  assert.equal(approvalSignals[0].upstream_accepted, false);
  assert.equal(JSON.stringify(operatorLogs).includes('SECRET_COMMAND_DO_NOT_LEAK'), false);
  assert.equal(JSON.stringify(sse.events).includes('SHOULD_NOT_SHOW'), false);

  const snap = JSON.parse(
    (await httpRequest(brain.baseUrl, `/v1/sessions/${session.session_id}`)).text,
  );
  assert.deepEqual(snap.messages, []);
});

test('cancel confirms only after native interrupted, reports unknown on timeout, and isolates late events', async (t) => {
  // Case 1: Interrupt ACK followed by delayed turn/completed interrupted -> confirmed cancel.
  {
    let completeInterrupted = null;
    const provider = createCodexSshProvider({
      target: 'operator@host.example',
      remoteCwd: '/srv/example/repo',
      limits: { interruptTimeoutMs: 500 },
      createTransport: ({ target, remoteCwd, onPid }) => createCodexSshTransport({
        target,
        remoteCwd,
        onPid,
        spawnImpl: () => createFakeSshChild({
          onWrite(frame, ctx) {
            if (frame.method === 'initialize') {
              ctx.sendJson({ id: frame.id, result: { platformOs: 'macos' } });
            } else if (frame.method === 'thread/start') {
              ctx.sendJson({ id: frame.id, result: makeThreadResponse('thr_c1') });
            } else if (frame.method === 'turn/start') {
              ctx.sendJson({ id: frame.id, result: { turn: makeTurn('nat_c1', 'inProgress') } });
              ctx.sendJson({
                method: 'item/agentMessage/delta',
                params: { threadId: 'thr_c1', turnId: 'nat_c1', itemId: 'm1', delta: 'partial' },
              });
            } else if (frame.method === 'turn/interrupt') {
              ctx.sendJson({ id: frame.id, result: {} });
              completeInterrupted = () => {
                ctx.sendJson({
                  method: 'turn/completed',
                  params: { threadId: 'thr_c1', turn: makeTurn('nat_c1', 'interrupted') },
                });
                ctx.sendJson({
                  method: 'item/agentMessage/delta',
                  params: { threadId: 'thr_c1', turnId: 'nat_c1', itemId: 'm1', delta: 'LATE' },
                });
              };
            }
          },
          onStdinEnd(ctx) {
            ctx.exit(0);
          },
        }).child,
      }),
    });

    const brain = await startBrain({ provider });
    t.after(() => brain.close());

    const session = JSON.parse(
      (await httpRequest(brain.baseUrl, '/v1/sessions', { method: 'POST', body: '{}' })).text,
    );
    await httpRequest(brain.baseUrl, `/v1/sessions/${session.session_id}/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ turn_id: 'c1', text: 'cancel test' }),
    });
    const sse = openSse(brain.baseUrl, `/v1/sessions/${session.session_id}/turns/c1/events`);
    await sse.ready;
    await sse.waitForCount(2);

    let cancelSettled = false;
    const cancelReq = httpRequest(
      brain.baseUrl,
      `/v1/sessions/${session.session_id}/turns/c1/cancel`,
      { method: 'POST' },
    ).then((res) => {
      cancelSettled = true;
      return res;
    });

    await new Promise((r) => setTimeout(r, 40));
    assert.equal(cancelSettled, false);
    assert.ok(completeInterrupted);
    completeInterrupted();

    const cancelRes = await cancelReq;
    const cancelJson = JSON.parse(cancelRes.text);
    assert.equal(cancelJson.status, 'cancelled');
    assert.equal(cancelJson.cancelled, true);

    await sse.waitForEnd();
    assert.equal(JSON.stringify(sse.events).includes('LATE'), false);
    const snap = JSON.parse(
      (await httpRequest(brain.baseUrl, `/v1/sessions/${session.session_id}`)).text,
    );
    assert.deepEqual(snap.messages, []);
  }

  // Case 2: Interrupt ACK with no native terminal -> cancellation_unknown: true, cancelled: false.
  {
    const provider = createCodexSshProvider({
      target: 'operator@host.example',
      remoteCwd: '/srv/example/repo',
      limits: { interruptTimeoutMs: 60 },
      createTransport: ({ target, remoteCwd, onPid }) => createCodexSshTransport({
        target,
        remoteCwd,
        onPid,
        spawnImpl: () => createFakeSshChild({
          onWrite(frame, ctx) {
            if (frame.method === 'initialize') {
              ctx.sendJson({ id: frame.id, result: { platformOs: 'macos' } });
            } else if (frame.method === 'thread/start') {
              ctx.sendJson({ id: frame.id, result: makeThreadResponse('thr_cu') });
            } else if (frame.method === 'turn/start') {
              ctx.sendJson({ id: frame.id, result: { turn: makeTurn('nat_cu', 'inProgress') } });
            } else if (frame.method === 'turn/interrupt') {
              ctx.sendJson({ id: frame.id, result: {} });
            }
          },
          onStdinEnd(ctx) {
            ctx.exit(0);
          },
        }).child,
      }),
    });

    const brain = await startBrain({ provider });
    t.after(() => brain.close());

    const session = JSON.parse(
      (await httpRequest(brain.baseUrl, '/v1/sessions', { method: 'POST', body: '{}' })).text,
    );
    await httpRequest(brain.baseUrl, `/v1/sessions/${session.session_id}/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ turn_id: 'cu1', text: 'stuck cancel' }),
    });
    const sse = openSse(brain.baseUrl, `/v1/sessions/${session.session_id}/turns/cu1/events`);
    await sse.ready;
    await sse.waitForCount(1);

    const cancelRes = await httpRequest(
      brain.baseUrl,
      `/v1/sessions/${session.session_id}/turns/cu1/cancel`,
      { method: 'POST' },
    );
    const cancelJson = JSON.parse(cancelRes.text);
    assert.equal(cancelJson.cancelled, false);
    assert.equal(cancelJson.cancellation_unknown, true);
    sse.abort();
  }
});

test('close closes stdin, sends SIGTERM only on deadline, never claims remote exit, and never retries accepted turn', async () => {
  // Graceful close: stdin closed, exits before deadline, no SIGTERM sent.
  {
    const fake = createFakeSshChild({
      pid: 9001,
      onStdinEnd(ctx) {
        setTimeout(() => ctx.exit(0), 10);
      },
    });
    const transport = createCodexSshTransport({
      target: 'operator@host.example',
      remoteCwd: '/srv/example/repo',
      closeTimeoutMs: 200,
      closeKillGraceMs: 100,
      spawnImpl: () => fake.child,
    });
    fake.sendStderr(`${REMOTE_PID_MARKER}9002\n`);
    const summary = await transport.close();
    assert.equal(fake.stdinEnded, true);
    assert.deepEqual(fake.signals, []);
    assert.equal(summary.exited, true);
    assert.equal(summary.signalSent, false);
    assert.equal(summary.timedOut, false);
    assert.equal(summary.localPid, 9001);
    assert.equal(summary.remoteLauncherPid, 9002);
    assert.equal(summary.remoteExitProven, false);
  }

  // Deadline close: sends SIGTERM only to owned SSH child.
  {
    const fake = createFakeSshChild({
      pid: 9101,
      onKill(sig, ctx) {
        if (sig === 'SIGTERM') {
          ctx.exit(null, 'SIGTERM');
        }
      },
    });
    const transport = createCodexSshTransport({
      target: 'operator@host.example',
      remoteCwd: '/srv/example/repo',
      closeTimeoutMs: 40,
      closeKillGraceMs: 100,
      spawnImpl: () => fake.child,
    });
    const summary = await transport.close();
    assert.equal(fake.stdinEnded, true);
    assert.deepEqual(fake.signals, ['SIGTERM']);
    assert.equal(summary.timedOut, true);
    assert.equal(summary.signalSent, true);
    assert.equal(summary.exited, true);
    assert.equal(summary.remoteExitProven, false);
  }

  // Accepted turn dropped mid-flight: NEVER auto-retried, transport NEVER auto-restarted.
  {
    let spawnCount = 0;
    let turnStartCount = 0;
    const provider = createCodexSshProvider({
      target: 'operator@host.example',
      remoteCwd: '/srv/example/repo',
      createTransport: ({ target, remoteCwd, onPid }) => createCodexSshTransport({
        target,
        remoteCwd,
        onPid,
        spawnImpl: () => {
          spawnCount += 1;
          return createFakeSshChild({
            onWrite(frame, ctx) {
              if (frame.method === 'initialize') {
                ctx.sendJson({ id: frame.id, result: { platformOs: 'macos' } });
              } else if (frame.method === 'thread/start') {
                ctx.sendJson({ id: frame.id, result: makeThreadResponse('thr_drop') });
              } else if (frame.method === 'turn/start') {
                turnStartCount += 1;
                ctx.sendJson({ id: frame.id, result: { turn: makeTurn('nat_drop', 'inProgress') } });
                ctx.exit(255);
              }
            },
          }).child;
        },
      }),
    });

    await assert.rejects(
      () => provider.streamChat({
        sessionId: 'sess_drop',
        turnId: 'turn_drop',
        currentText: 'Once only',
        messages: [{ role: 'user', content: 'Once only' }],
        onDelta: () => {},
      }),
      (err) => err.code === 'provider_unavailable' && err.cancellationUnknown === true,
    );
    await assert.rejects(
      () => provider.streamChat({
        sessionId: 'sess_drop',
        turnId: 'turn_drop_2',
        currentText: 'Should not respawn',
        messages: [{ role: 'user', content: 'Should not respawn' }],
        onDelta: () => {},
      }),
      (err) => err.code === 'provider_unavailable',
    );
    assert.equal(spawnCount, 1);
    assert.equal(turnStartCount, 1);
    await provider.close();
  }
});
