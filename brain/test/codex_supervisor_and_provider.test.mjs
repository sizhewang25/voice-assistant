import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createCodexProvider } from '../src/codex/provider.mjs';
import {
  ACCEPTED_CODEX_VERSIONS,
  CODEX_APP_SERVER_ARGS,
  createCodexSupervisor,
  createDefaultRuntimePolicyVerifier,
  parseCodexVersionOutput,
  validateCodexBinaryPath,
} from '../src/codex/supervisor.mjs';
import { loadConfig } from '../src/config.mjs';
import { createBrainServer } from '../src/http_server.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_SCRIPT = path.join(THIS_DIR, 'fixtures', 'codex_app_server_fixture.mjs');

function shSingleQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function sha256Text(value) {
  if (typeof value !== 'string') {
    return null;
  }
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function waitForCondition(predicate, timeoutMs = 2000, intervalMs = 10) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) {
      return value;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return null;
}

function createFixtureBinary(t, opts = {}) {
  const wrapperDir = fs.mkdtempSync(path.join(os.tmpdir(), 'va-codex-test-bin-'));
  const wrapperPath = path.join(wrapperDir, 'codex-fixture');
  const metaFile = path.join(wrapperDir, 'meta.jsonl');

  const flags = [`--fixture-meta-file=${metaFile}`];
  if (opts.mode) {
    flags.push(`--fixture-mode=${opts.mode}`);
  }
  if (opts.version !== undefined) {
    flags.push(`--fixture-version=${opts.version}`);
  }
  if (opts.versionHang) {
    flags.push('--fixture-version-hang');
  }
  if (opts.versionFloodBytes) {
    flags.push(`--fixture-version-flood=${opts.versionFloodBytes}`);
  }
  if (opts.versionExitCode) {
    flags.push(`--fixture-version-exit=${opts.versionExitCode}`);
  }
  if (opts.ignoreSigterm) {
    flags.push('--fixture-ignore-sigterm');
  }
  if (opts.cancelDelayMs !== undefined) {
    flags.push(`--fixture-cancel-delay-ms=${opts.cancelDelayMs}`);
  }
  if (opts.lateTerminalMs !== undefined) {
    flags.push(`--fixture-late-terminal-ms=${opts.lateTerminalMs}`);
  }
  if (opts.lateTerminalStatus !== undefined) {
    flags.push(`--fixture-late-terminal-status=${opts.lateTerminalStatus}`);
  }
  if (opts.oversizeBytes !== undefined) {
    flags.push(`--fixture-oversize-bytes=${opts.oversizeBytes}`);
  }
  if (opts.idleFaultDelayMs !== undefined) {
    flags.push(`--fixture-idle-fault-delay-ms=${opts.idleFaultDelayMs}`);
  }

  const execArgs = [
    shSingleQuote(process.execPath),
    shSingleQuote(FIXTURE_SCRIPT),
    ...flags.map(shSingleQuote),
    '"$@"',
  ].join(' ');

  const script = `#!/bin/sh\nexec ${execArgs}\n`;
  fs.writeFileSync(wrapperPath, script, { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(wrapperPath, 0o755);

  const realPath = fs.realpathSync(wrapperPath);
  const sha256 = sha256File(realPath);

  t.after(() => {
    fs.rmSync(wrapperDir, { recursive: true, force: true });
  });

  const readMeta = () => {
    if (!fs.existsSync(metaFile)) {
      return [];
    }
    const raw = fs.readFileSync(metaFile, 'utf8').trim();
    if (!raw) {
      return [];
    }
    return raw.split('\n').map((line) => JSON.parse(line));
  };

  const waitForMeta = async (predicate, timeoutMs = 1000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const entries = readMeta();
      const match = entries.find(predicate);
      if (match) {
        return match;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    return null;
  };

  return {
    wrapperDir,
    binaryPath: wrapperPath,
    realPath,
    sha256,
    metaFile,
    readMeta,
    waitForMeta,
  };
}

function makeExactFixtureVerifier(fixture, expectedVersion = '0.178.0-alpha.5') {
  return {
    verify({ binaryRealPath, binarySha256, version, args }) {
      assert.equal(binaryRealPath, fixture.realPath);
      assert.equal(binarySha256, fixture.sha256);
      assert.equal(version, expectedVersion);
      assert.deepEqual(args, CODEX_APP_SERVER_ARGS);
      return {
        verified: true,
        expectedRealPath: fixture.realPath,
        expectedSha256: fixture.sha256,
        expectedVersion,
        expectedArgs: [...CODEX_APP_SERVER_ARGS],
      };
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

function httpRequest(baseUrl, reqPath, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(reqPath, baseUrl);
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

test('version validation accepts only 0.178.0 and 0.178.0-alpha.5 and blocks PATH/shell injection', async (t) => {
  assert.deepEqual(ACCEPTED_CODEX_VERSIONS, ['0.178.0', '0.178.0-alpha.5']);
  assert.equal(parseCodexVersionOutput('0.178.0\n'), '0.178.0');
  assert.equal(parseCodexVersionOutput('codex-cli 0.178.0-alpha.5\r\n'), '0.178.0-alpha.5');
  assert.equal(parseCodexVersionOutput('codex 0.178.0'), '0.178.0');

  for (const badVersion of [
    '0.177.0',
    '0.178.1',
    '0.178.0-alpha.50',
    'codex-cli 0.178.0-beta.1',
    'codex-cli 0.178.0 extra',
    'codex-cli 0.178.0\nwarning',
    '',
  ]) {
    assert.throws(
      () => parseCodexVersionOutput(badVersion),
      (err) => err.code === 'codex_runtime_unverified',
      `Expected rejection for version "${badVersion}"`,
    );
  }

  for (const badPath of ['codex', './codex', 'bin/codex', '', '   ', '/tmp/codex\0bad', '/tmp/codex\nid']) {
    assert.throws(
      () => validateCodexBinaryPath(badPath),
      (err) => err.code === 'invalid_config',
      `Expected invalid_config for path "${badPath}"`,
    );
  }

  // Shell injection characters are never passed to a shell.
  const shellInjectSup = createCodexSupervisor({ binaryPath: '/bin/echo;id' });
  t.after(() => shellInjectSup.close());
  await assert.rejects(
    () => shellInjectSup.probeVersion(),
    (err) => err.code === 'provider_unavailable',
  );

  // Fixture --version accepted with compatibility_proven: false and optional SHA pin.
  const okFix = createFixtureBinary(t, { version: 'codex-cli 0.178.0' });
  const supOk = createCodexSupervisor({
    binaryPath: okFix.binaryPath,
    binarySha256: okFix.sha256.toUpperCase(),
  });
  t.after(() => supOk.close());
  const probe = await supOk.probeVersion();
  assert.equal(probe.version, '0.178.0');
  assert.equal(probe.accepted, true);
  assert.equal(probe.compatibility_proven, false);
  assert.equal(probe.sha256, okFix.sha256);
  assert.equal(probe.sha256_pinned, true);
  assert.equal(okFix.readMeta().every((m) => m.event === 'version_probe'), true);

  // SHA pin mismatch fails closed before running binary.
  const badShaFix = createFixtureBinary(t);
  const supBadSha = createCodexSupervisor({
    binaryPath: badShaFix.binaryPath,
    binarySha256: '0'.repeat(64),
  });
  t.after(() => supBadSha.close());
  await assert.rejects(
    () => supBadSha.probeVersion(),
    (err) => err.code === 'codex_runtime_unverified' && err.reason === 'binary_sha256_mismatch',
  );
  assert.deepEqual(badShaFix.readMeta(), []);

  // Version mismatch, non-zero exit, hang timeout, and oversize output flood.
  const mismatchFix = createFixtureBinary(t, { version: 'codex-cli 0.177.9' });
  const supMismatch = createCodexSupervisor({ binaryPath: mismatchFix.binaryPath });
  t.after(() => supMismatch.close());
  await assert.rejects(
    () => supMismatch.probeVersion(),
    (err) => err.code === 'codex_runtime_unverified' && err.reason === 'version_unsupported',
  );

  const exitFix = createFixtureBinary(t, { versionExitCode: 2 });
  const supExit = createCodexSupervisor({ binaryPath: exitFix.binaryPath });
  t.after(() => supExit.close());
  await assert.rejects(
    () => supExit.probeVersion(),
    (err) => err.code === 'provider_unavailable' && err.reason === 'version_probe_exit',
  );

  const hangFix = createFixtureBinary(t, { versionHang: true });
  const supHang = createCodexSupervisor({
    binaryPath: hangFix.binaryPath,
    limits: { versionTimeoutMs: 80, stopTimeoutMs: 150, killTimeoutMs: 150 },
  });
  t.after(() => supHang.close());
  await assert.rejects(
    () => supHang.probeVersion(),
    (err) => err.code === 'provider_unavailable' && err.reason === 'version_probe_timeout',
  );
  for (const entry of hangFix.readMeta()) {
    assert.equal(isPidAlive(entry.pid), false);
  }

  const floodFix = createFixtureBinary(t, { versionFloodBytes: 8192 });
  const supFlood = createCodexSupervisor({
    binaryPath: floodFix.binaryPath,
    limits: { maxVersionOutputBytes: 128, versionTimeoutMs: 500 },
  });
  t.after(() => supFlood.close());
  await assert.rejects(
    () => supFlood.probeVersion(),
    (err) => err.code === 'provider_unavailable' && err.reason === 'version_probe_oversize',
  );
  for (const entry of floodFix.readMeta()) {
    assert.equal(isPidAlive(entry.pid), false);
  }
});

test('config preserves unconfigured/Ollama defaults and refuses codex env bypass', () => {
  const unconf = loadConfig({});
  assert.equal(unconf.providerMode, 'unconfigured');
  assert.equal(unconf.providerConfigured, false);

  const ollama = loadConfig({
    OLLAMA_BASE_URL: 'http://127.0.0.1:11434',
    OLLAMA_MODEL: 'qwen-test',
  });
  assert.equal(ollama.providerMode, 'ollama');
  assert.equal(ollama.providerConfigured, true);

  const codex = loadConfig({
    BRAIN_PROVIDER: 'codex',
    CODEX_BINARY_PATH: '/opt/codex/bin/codex',
    CODEX_ALLOW_UNVERIFIED: 'true',
    CODEX_NO_TOOLS_VERIFIED: 'true',
  });
  assert.equal(codex.providerMode, 'codex');
  assert.equal(codex.codexBinaryPath, '/opt/codex/bin/codex');
  assert.equal(codex.providerConfigured, false);

  assert.throws(
    () => loadConfig({ BRAIN_PROVIDER: 'codex', CODEX_BINARY_PATH: 'codex' }),
    (err) => err.code === 'invalid_config',
  );
  assert.throws(
    () => loadConfig({ BRAIN_PROVIDER: 'unknown' }),
    (err) => err.code === 'invalid_config',
  );
});

test('default policy verifier refuses before spawning app-server and identity mismatch is rejected', async (t) => {
  const defaultVerdict = createDefaultRuntimePolicyVerifier().verify();
  assert.equal(defaultVerdict.verified, false);
  assert.equal(defaultVerdict.code, 'codex_runtime_unverified');
  assert.equal(defaultVerdict.noToolsProven, false);
  assert.ok(defaultVerdict.blockers.length >= 3);

  const fixture = createFixtureBinary(t);

  // Supervisor with default verifier refuses without even invoking fixture.
  const sup = createCodexSupervisor({ binaryPath: fixture.binaryPath });
  t.after(() => sup.close());
  await assert.rejects(
    () => sup.start(),
    (err) => err.code === 'codex_runtime_unverified',
  );
  assert.equal(sup.state, 'closed');
  assert.deepEqual(fixture.readMeta(), []);

  // Brain server with default codex provider honestly reports unconfigured and returns codex_runtime_unverified.
  const provider = createCodexProvider({ binaryPath: fixture.binaryPath });
  const brain = await startBrain({ provider });
  t.after(() => brain.close());

  const health = JSON.parse((await httpRequest(brain.baseUrl, '/healthz')).text);
  assert.equal(health.provider_configured, false);

  const sess = JSON.parse(
    (await httpRequest(brain.baseUrl, '/v1/sessions', { method: 'POST' })).text,
  );
  const turnRes = await httpRequest(brain.baseUrl, `/v1/sessions/${sess.session_id}/turns`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ turn_id: 'unv_1', text: 'hello' }),
  });
  assert.equal(turnRes.status, 202);
  const turn = JSON.parse(turnRes.text);
  assert.equal(turn.status, 'error');
  assert.equal(turn.error.code, 'codex_runtime_unverified');
  assert.equal(turn.telemetry.outcome, 'codex_runtime_unverified');
  assert.deepEqual(fixture.readMeta(), []);

  // Blank { verified: true } without exact binary identity must be rejected before spawn.
  const blankSup = createCodexSupervisor({
    binaryPath: fixture.binaryPath,
    policyVerifier: { verify: () => ({ verified: true }) },
  });
  t.after(() => blankSup.close());
  await assert.rejects(
    () => blankSup.start(),
    (err) => err.code === 'codex_runtime_unverified' && err.reason === 'verifier_identity_mismatch',
  );
  assert.equal(fixture.readMeta().some((m) => m.event === 'spawn'), false);
});

test('supervisor owns empty mkdtemp cwd, preserves HOME/CODEX_HOME, handles hang/exit/SIGKILL, and cleans only own dir', async (t) => {
  const unrelatedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'va-codex-unrelated-'));
  t.after(() => fs.rmSync(unrelatedDir, { recursive: true, force: true }));

  // Normal spawn + close cleanup.
  {
    const fixture = createFixtureBinary(t);
    const sup = createCodexSupervisor({
      binaryPath: fixture.binaryPath,
      policyVerifier: makeExactFixtureVerifier(fixture),
      limits: { stopTimeoutMs: 500, killTimeoutMs: 500 },
    });
    const started = await sup.start();
    const createdCwd = started.cwd;
    assert.ok(fs.existsSync(createdCwd));
    assert.notEqual(createdCwd, unrelatedDir);

    const meta = await fixture.waitForMeta((m) => m.event === 'spawn');
    assert.ok(meta);
    assert.deepEqual(meta.argv, ['app-server', '--listen', 'stdio://']);
    assert.equal(meta.cwd_entry_count, 0);
    assert.equal(meta.home_hash, sha256Text(process.env.HOME));
    assert.equal(meta.codex_home_hash, sha256Text(process.env.CODEX_HOME));
    assert.equal(meta.home_equals_cwd, false);
    assert.equal(meta.codex_home_equals_cwd, false);

    const closeInfo = await sup.close();
    assert.equal(closeInfo.closed, true);
    assert.equal(closeInfo.exited, true);
    assert.equal(closeInfo.cwd_removed, true);
    assert.equal(fs.existsSync(createdCwd), false);
    assert.equal(fs.existsSync(unrelatedDir), true);
    assert.equal(isPidAlive(meta.pid), false);
  }

  // ignore_sigterm escalates to SIGKILL on own child only and cleans up cwd.
  {
    const fixture = createFixtureBinary(t, { ignoreSigterm: true });
    const sup = createCodexSupervisor({
      binaryPath: fixture.binaryPath,
      policyVerifier: makeExactFixtureVerifier(fixture),
      limits: { stopTimeoutMs: 120, killTimeoutMs: 500 },
    });
    const started = await sup.start();
    const createdCwd = started.cwd;
    const spawned = await fixture.waitForMeta((m) => m.event === 'spawn');
    assert.ok(spawned);
    const closeInfo = await sup.close();
    assert.equal(closeInfo.closed, true);
    assert.equal(closeInfo.exited, true);
    assert.equal(closeInfo.signal_used, 'SIGKILL');
    assert.equal(closeInfo.cwd_removed, true);
    assert.equal(fs.existsSync(createdCwd), false);
    assert.equal(isPidAlive(spawned.pid), false);
    assert.equal(fixture.readMeta().some((m) => m.event === 'sigterm_ignored'), true);
  }

  // exit_on_start cleans up owned cwd and does not restart.
  {
    const fixture = createFixtureBinary(t, { mode: 'exit_on_start' });
    const provider = createCodexProvider({
      binaryPath: fixture.binaryPath,
      policyVerifier: makeExactFixtureVerifier(fixture),
    });
    t.after(() => provider.close());
    await assert.rejects(
      () => provider.streamChat({
        sessionId: 'sess_e1',
        turnId: 'turn_e1',
        currentText: 'hello',
        onDelta: () => {},
      }),
      (err) => err.code === 'provider_unavailable',
    );
    const spawnMeta = await fixture.waitForMeta((m) => m.event === 'spawn');
    await provider.close();
    if (spawnMeta) {
      assert.equal(fs.existsSync(spawnMeta.cwd), false);
      assert.equal(isPidAlive(spawnMeta.pid), false);
    }
    await assert.rejects(
      () => provider.streamChat({
        sessionId: 'sess_e1',
        turnId: 'turn_e2',
        currentText: 'retry',
        onDelta: () => {},
      }),
      (err) => err.code === 'provider_unavailable',
    );
    assert.equal(fixture.readMeta().filter((m) => m.event === 'spawn').length <= 1, true);
  }

  // hang_start handshake times out cleanly via provider and removes owned cwd.
  {
    const fixture = createFixtureBinary(t, { mode: 'hang_start' });
    const provider = createCodexProvider({
      binaryPath: fixture.binaryPath,
      policyVerifier: makeExactFixtureVerifier(fixture),
      supervisorLimits: { startupTimeoutMs: 120, stopTimeoutMs: 120, killTimeoutMs: 300 },
    });
    t.after(() => provider.close());

    await assert.rejects(
      () => provider.streamChat({
        sessionId: 'sess_h1',
        turnId: 'turn_h1',
        currentText: 'hello',
        onDelta: () => {},
      }),
      (err) => err.code === 'provider_unavailable',
    );
    const spawnMeta = fixture.readMeta().find((m) => m.event === 'spawn');
    assert.ok(spawnMeta);
    await provider.close();
    assert.equal(fs.existsSync(spawnMeta.cwd), false);
    assert.equal(isPidAlive(spawnMeta.pid), false);
  }
});

test('HTTP/SSE multi-turn shares one native thread, sends new text only, denies server requests, and closes cleanly', async (t) => {
  const fixture = createFixtureBinary(t, { mode: 'normal' });
  const bridgeEvents = [];
  const provider = createCodexProvider({
    binaryPath: fixture.binaryPath,
    policyVerifier: makeExactFixtureVerifier(fixture),
    onBridgeEvent: (ev) => bridgeEvents.push(ev),
  });
  const brain = await startBrain({ provider });

  const sess = JSON.parse(
    (await httpRequest(brain.baseUrl, '/v1/sessions', { method: 'POST' })).text,
  );

  // Turn 1
  const t1Text = 'First secret prompt';
  await httpRequest(brain.baseUrl, `/v1/sessions/${sess.session_id}/turns`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ turn_id: 't1', text: t1Text }),
  });
  const sse1 = await httpRequest(brain.baseUrl, `/v1/sessions/${sess.session_id}/turns/t1/events`);
  const frames1 = parseSseFrames(sse1.text);
  assert.equal(frames1[frames1.length - 1].event, 'turn.completed');
  const text1 = frames1
    .filter((f) => f.event === 'message.delta')
    .map((f) => f.data.data.text)
    .join('');
  assert.equal(text1, `reply#1:len=${t1Text.length}`);

  // Turn 2 (must reuse native thread and send ONLY new text, not full history).
  const t2Text = 'Second!';
  await httpRequest(brain.baseUrl, `/v1/sessions/${sess.session_id}/turns`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ turn_id: 't2', text: t2Text }),
  });
  const sse2 = await httpRequest(brain.baseUrl, `/v1/sessions/${sess.session_id}/turns/t2/events`);
  const frames2 = parseSseFrames(sse2.text);
  assert.equal(frames2[frames2.length - 1].event, 'turn.completed');
  const text2 = frames2
    .filter((f) => f.event === 'message.delta')
    .map((f) => f.data.data.text)
    .join('');
  assert.equal(text2, `reply#2:len=${t2Text.length}`);

  const meta = fixture.readMeta();
  assert.equal(meta.filter((m) => m.event === 'spawn').length, 1);
  assert.equal(meta.filter((m) => m.event === 'thread_start').length, 1);
  const turnStarts = meta.filter((m) => m.event === 'turn_start');
  assert.equal(turnStarts.length, 2);
  assert.equal(turnStarts[0].thread_id, turnStarts[1].thread_id);
  assert.equal(turnStarts[1].input_count, 1);
  assert.equal(turnStarts[1].text_len, t2Text.length);
  assert.equal(turnStarts[1].text_sha256, sha256Text(t2Text));
  assert.equal(JSON.stringify(meta).includes(t1Text), false);
  assert.equal(JSON.stringify(meta).includes(t2Text), false);

  const spawnMeta = meta.find((m) => m.event === 'spawn');
  assert.ok(spawnMeta);
  const spawnCwd = spawnMeta.cwd;
  await brain.close();
  assert.equal(fs.existsSync(spawnCwd), false);
  assert.equal(isPidAlive(spawnMeta.pid), false);

  // Server request denial and unsupported tool event surface honestly.
  const toolFix = createFixtureBinary(t, { mode: 'server_request_and_tool' });
  const toolEvents = [];
  const toolProvider = createCodexProvider({
    binaryPath: toolFix.binaryPath,
    policyVerifier: makeExactFixtureVerifier(toolFix),
    onBridgeEvent: (ev) => toolEvents.push(ev),
  });
  const toolBrain = await startBrain({ provider: toolProvider });
  t.after(() => toolBrain.close());

  const toolSess = JSON.parse(
    (await httpRequest(toolBrain.baseUrl, '/v1/sessions', { method: 'POST' })).text,
  );
  await httpRequest(toolBrain.baseUrl, `/v1/sessions/${toolSess.session_id}/turns`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ turn_id: 'tool_1', text: 'check' }),
  });
  const toolSse = await httpRequest(toolBrain.baseUrl, `/v1/sessions/${toolSess.session_id}/turns/tool_1/events`);
  const toolFrames = parseSseFrames(toolSse.text);
  assert.equal(toolFrames[toolFrames.length - 1].event, 'turn.completed');
  const denialMeta = await toolFix.waitForMeta(
    (m) => m.event === 'server_request_reply' && m.error_code === -32001,
  );
  assert.ok(denialMeta);
  const flagged = toolEvents.find((e) => e.type === 'codex.unsupported_tool_event');
  assert.ok(flagged);
  assert.equal(flagged.data.upstream_prevention_proven, false);
});

test('propagates quota failures, retries, and empty_output via HTTP/SSE', async (t) => {
  // Quota failure.
  {
    const fix = createFixtureBinary(t, { mode: 'quota_fail' });
    const brain = await startBrain({
      provider: createCodexProvider({
        binaryPath: fix.binaryPath,
        policyVerifier: makeExactFixtureVerifier(fix),
      }),
    });
    t.after(() => brain.close());

    const sess = JSON.parse((await httpRequest(brain.baseUrl, '/v1/sessions', { method: 'POST' })).text);
    await httpRequest(brain.baseUrl, `/v1/sessions/${sess.session_id}/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ turn_id: 'q1', text: 'quota' }),
    });
    const sse = await httpRequest(brain.baseUrl, `/v1/sessions/${sess.session_id}/turns/q1/events`);
    const terminal = parseSseFrames(sse.text).at(-1);
    assert.equal(terminal.event, 'turn.error');
    assert.equal(terminal.data.data.code, 'rate_limited');
    assert.equal(terminal.data.data.retryable, false);
    assert.equal(JSON.stringify(terminal).includes('synthetic_private_billing_secret'), false);
  }

  // willRetry: true recovers cleanly.
  {
    const fix = createFixtureBinary(t, { mode: 'retry_then_complete' });
    const events = [];
    const brain = await startBrain({
      provider: createCodexProvider({
        binaryPath: fix.binaryPath,
        policyVerifier: makeExactFixtureVerifier(fix),
        onBridgeEvent: (ev) => events.push(ev),
      }),
    });
    t.after(() => brain.close());

    const sess = JSON.parse((await httpRequest(brain.baseUrl, '/v1/sessions', { method: 'POST' })).text);
    await httpRequest(brain.baseUrl, `/v1/sessions/${sess.session_id}/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ turn_id: 'r1', text: 'retry' }),
    });
    const sse = await httpRequest(brain.baseUrl, `/v1/sessions/${sess.session_id}/turns/r1/events`);
    const terminal = parseSseFrames(sse.text).at(-1);
    assert.equal(terminal.event, 'turn.completed');
    assert.equal(events.some((e) => e.type === 'codex.turn_retry'), true);
    assert.equal(events.some((e) => e.type === 'codex.rate_limits'), true);
  }

  // Empty output fails visibly.
  {
    const fix = createFixtureBinary(t, { mode: 'empty_output' });
    const brain = await startBrain({
      provider: createCodexProvider({
        binaryPath: fix.binaryPath,
        policyVerifier: makeExactFixtureVerifier(fix),
      }),
    });
    t.after(() => brain.close());

    const sess = JSON.parse((await httpRequest(brain.baseUrl, '/v1/sessions', { method: 'POST' })).text);
    await httpRequest(brain.baseUrl, `/v1/sessions/${sess.session_id}/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ turn_id: 'e1', text: 'empty' }),
    });
    const sse = await httpRequest(brain.baseUrl, `/v1/sessions/${sess.session_id}/turns/e1/events`);
    const terminal = parseSseFrames(sse.text).at(-1);
    assert.equal(terminal.event, 'turn.error');
    assert.equal(terminal.data.data.code, 'empty_output');
  }
});

test('cancel ACK alone keeps native occupancy locked after local cancel terminal; confirmed terminal unlocks', async (t) => {
  // Case 1: cancel_ack_only blocks subsequent turns across sessions even after brain-local cancel.
  {
    const fix = createFixtureBinary(t, { mode: 'cancel_ack_only' });
    const provider = createCodexProvider({
      binaryPath: fix.binaryPath,
      policyVerifier: makeExactFixtureVerifier(fix),
      limits: { interruptTimeoutMs: 120 },
    });
    const brain = await startBrain({ provider });
    t.after(() => brain.close());

    const s1 = JSON.parse((await httpRequest(brain.baseUrl, '/v1/sessions', { method: 'POST' })).text);
    const s2 = JSON.parse((await httpRequest(brain.baseUrl, '/v1/sessions', { method: 'POST' })).text);

    await httpRequest(brain.baseUrl, `/v1/sessions/${s1.session_id}/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ turn_id: 'c1', text: 'hold' }),
    });
    const acceptedMeta = await fix.waitForMeta((m) => m.event === 'turn_start', 2000);
    assert.ok(acceptedMeta);
    const acceptedSnap = await waitForCondition(async () => {
      const snap = JSON.parse(
        (await httpRequest(brain.baseUrl, `/v1/sessions/${s1.session_id}/turns/c1`)).text,
      );
      return snap.assistant_text === 'partial' ? snap : null;
    }, 2000);
    assert.ok(acceptedSnap);

    const cancelRes = JSON.parse(
      (await httpRequest(brain.baseUrl, `/v1/sessions/${s1.session_id}/turns/c1/cancel`, { method: 'POST' })).text,
    );
    assert.equal(cancelRes.status, 'cancelled');
    assert.equal(cancelRes.cancelled, true);

    const interruptMeta = await fix.waitForMeta((m) => m.event === 'interrupt', 2000);
    assert.ok(interruptMeta);

    // Wait deterministically past interrupt timeout until native occupancy becomes uncertain.
    const uncertainOcc = await waitForCondition(() => {
      const occ = provider.getOccupancy();
      return occ.uncertain_sessions === 1 ? occ : null;
    }, 2000);
    assert.ok(uncertainOcc);
    assert.equal(provider.getOccupancy().occupied, true);
    assert.equal(provider.getOccupancy().uncertain_sessions, 1);

    // Subsequent turn on another session MUST fail with turn_conflict and send NO second turn/start.
    await httpRequest(brain.baseUrl, `/v1/sessions/${s2.session_id}/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ turn_id: 'c2', text: 'blocked' }),
    });
    const snap2 = await waitForCondition(async () => {
      const snap = JSON.parse(
        (await httpRequest(brain.baseUrl, `/v1/sessions/${s2.session_id}/turns/c2`)).text,
      );
      return snap.status !== 'running' ? snap : null;
    }, 2000);
    assert.ok(snap2);
    assert.equal(snap2.status, 'error');
    assert.equal(snap2.error.code, 'turn_conflict');
    assert.equal(fix.readMeta().filter((m) => m.event === 'turn_start').length, 1);

    const spawnMeta = fix.readMeta().find((m) => m.event === 'spawn');
    assert.ok(spawnMeta);
    await brain.close();
    assert.equal(fs.existsSync(spawnMeta.cwd), false);
    assert.equal(isPidAlive(spawnMeta.pid), false);
  }

  // Case 2: cancel_wait_terminal blocks before terminal arrives, then unlocks cleanly after interrupted terminal.
  {
    const fix = createFixtureBinary(t, { mode: 'cancel_wait_terminal', cancelDelayMs: 220 });
    const provider = createCodexProvider({
      binaryPath: fix.binaryPath,
      policyVerifier: makeExactFixtureVerifier(fix),
      limits: { interruptTimeoutMs: 1000 },
    });
    const brain = await startBrain({ provider });
    t.after(() => brain.close());

    const s1 = JSON.parse((await httpRequest(brain.baseUrl, '/v1/sessions', { method: 'POST' })).text);
    await httpRequest(brain.baseUrl, `/v1/sessions/${s1.session_id}/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ turn_id: 'cw1', text: 'stop' }),
    });
    const acceptedMeta = await fix.waitForMeta((m) => m.event === 'turn_start', 2000);
    assert.ok(acceptedMeta);
    const acceptedSnap = await waitForCondition(async () => {
      const snap = JSON.parse(
        (await httpRequest(brain.baseUrl, `/v1/sessions/${s1.session_id}/turns/cw1`)).text,
      );
      return snap.assistant_text === 'partial' ? snap : null;
    }, 2000);
    assert.ok(acceptedSnap);

    await httpRequest(brain.baseUrl, `/v1/sessions/${s1.session_id}/turns/cw1/cancel`, { method: 'POST' });

    // Immediately after local cancel (before native interrupted arrives), occupancy is still locked.
    assert.equal(provider.getOccupancy().occupied, true);
    const interruptMeta = await fix.waitForMeta((m) => m.event === 'interrupt', 2000);
    assert.ok(interruptMeta);

    await httpRequest(brain.baseUrl, `/v1/sessions/${s1.session_id}/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ turn_id: 'cw_blocked', text: 'too-soon' }),
    });
    const blockedSnap = await waitForCondition(async () => {
      const snap = JSON.parse(
        (await httpRequest(brain.baseUrl, `/v1/sessions/${s1.session_id}/turns/cw_blocked`)).text,
      );
      return snap.status !== 'running' ? snap : null;
    }, 2000);
    assert.ok(blockedSnap);
    assert.equal(blockedSnap.status, 'error');
    assert.equal(blockedSnap.error.code, 'turn_conflict');

    // After native interrupted terminal arrives, occupancy clears and next turn runs on same thread.
    const clearedOcc = await waitForCondition(() => {
      const occ = provider.getOccupancy();
      return !occ.occupied ? occ : null;
    }, 2000);
    assert.ok(clearedOcc);
    assert.equal(provider.getOccupancy().occupied, false);

    await httpRequest(brain.baseUrl, `/v1/sessions/${s1.session_id}/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ turn_id: 'cw2', text: 'after-confirm' }),
    });
    const sse2 = await httpRequest(brain.baseUrl, `/v1/sessions/${s1.session_id}/turns/cw2/events`);
    assert.equal(parseSseFrames(sse2.text).at(-1).event, 'turn.completed');

    const turnStarts = fix.readMeta().filter((m) => m.event === 'turn_start');
    assert.equal(turnStarts.length, 2);
    assert.equal(turnStarts[0].thread_id, turnStarts[1].thread_id);

    const spawnMeta = fix.readMeta().find((m) => m.event === 'spawn');
    assert.ok(spawnMeta);
    await brain.close();
    assert.equal(fs.existsSync(spawnMeta.cwd), false);
    assert.equal(isPidAlive(spawnMeta.pid), false);
  }
});

test('crash mid-turn and turn_start timeout never replay or auto-restart; TTL release respects uncertainty', async (t) => {
  // Crash mid-turn: no restart, no replay.
  {
    const fix = createFixtureBinary(t, { mode: 'crash_mid_turn' });
    const provider = createCodexProvider({
      binaryPath: fix.binaryPath,
      policyVerifier: makeExactFixtureVerifier(fix),
    });
    const brain = await startBrain({ provider });
    t.after(() => brain.close());

    const sess = JSON.parse((await httpRequest(brain.baseUrl, '/v1/sessions', { method: 'POST' })).text);
    await httpRequest(brain.baseUrl, `/v1/sessions/${sess.session_id}/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ turn_id: 'cr1', text: 'boom' }),
    });
    const sse1 = await httpRequest(brain.baseUrl, `/v1/sessions/${sess.session_id}/turns/cr1/events`);
    assert.equal(parseSseFrames(sse1.text).at(-1).event, 'turn.error');

    await httpRequest(brain.baseUrl, `/v1/sessions/${sess.session_id}/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ turn_id: 'cr2', text: 'retry-after-crash' }),
    });
    await new Promise((r) => setTimeout(r, 40));
    const snap2 = JSON.parse(
      (await httpRequest(brain.baseUrl, `/v1/sessions/${sess.session_id}/turns/cr2`)).text,
    );
    assert.equal(snap2.status, 'error');
    assert.equal(snap2.error.code, 'provider_unavailable');
    assert.equal(fix.readMeta().filter((m) => m.event === 'spawn').length, 1);
  }

  // turn_start timeout marks uncertain and TTL expiry must NOT release uncertain native mapping.
  {
    let now = 1000;
    const fix = createFixtureBinary(t, { mode: 'turn_start_timeout' });
    const provider = createCodexProvider({
      binaryPath: fix.binaryPath,
      policyVerifier: makeExactFixtureVerifier(fix),
      limits: { requestTimeoutMs: 80, sessionTtlMs: 500 },
      clock: () => now,
    });
    const brain = await startBrain({
      provider,
      limits: { sessionTtlMs: 500 },
      clock: () => now,
    });
    t.after(() => brain.close());

    const sess = JSON.parse((await httpRequest(brain.baseUrl, '/v1/sessions', { method: 'POST' })).text);
    await httpRequest(brain.baseUrl, `/v1/sessions/${sess.session_id}/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ turn_id: 'to1', text: 'hang-submit' }),
    });
    const sse1 = await httpRequest(brain.baseUrl, `/v1/sessions/${sess.session_id}/turns/to1/events`);
    assert.equal(parseSseFrames(sse1.text).at(-1).event, 'turn.error');

    // Expire HTTP session; provider must keep uncertain native thread locked.
    now += 1000;
    brain.store.pruneExpiredSessions();
    assert.equal(provider.getOccupancy().uncertain_sessions, 1);
    assert.equal(provider.releaseSession(sess.session_id).released, false);

    // New session must be blocked because native occupancy is still uncertain.
    const sess2 = JSON.parse((await httpRequest(brain.baseUrl, '/v1/sessions', { method: 'POST' })).text);
    await httpRequest(brain.baseUrl, `/v1/sessions/${sess2.session_id}/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ turn_id: 'to2', text: 'should-block' }),
    });
    await new Promise((r) => setTimeout(r, 40));
    const snap2 = JSON.parse(
      (await httpRequest(brain.baseUrl, `/v1/sessions/${sess2.session_id}/turns/to2`)).text,
    );
    assert.equal(snap2.status, 'error');
    assert.equal(snap2.error.code, 'turn_conflict');
    assert.equal(fix.readMeta().filter((m) => m.event === 'turn_start').length, 1);
  }

  // Idle completed session IS cleanly released on TTL expiry.
  {
    let now = 1000;
    const fix = createFixtureBinary(t, { mode: 'normal' });
    const provider = createCodexProvider({
      binaryPath: fix.binaryPath,
      policyVerifier: makeExactFixtureVerifier(fix),
      limits: { sessionTtlMs: 500 },
      clock: () => now,
    });
    const brain = await startBrain({
      provider,
      limits: { sessionTtlMs: 500 },
      clock: () => now,
    });
    t.after(() => brain.close());

    const sess = JSON.parse((await httpRequest(brain.baseUrl, '/v1/sessions', { method: 'POST' })).text);
    await httpRequest(brain.baseUrl, `/v1/sessions/${sess.session_id}/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ turn_id: 'ok1', text: 'done' }),
    });
    await httpRequest(brain.baseUrl, `/v1/sessions/${sess.session_id}/turns/ok1/events`);

    now += 1000;
    brain.store.pruneExpiredSessions();
    assert.equal(provider.getOccupancy().occupied, false);
    assert.equal(provider.releaseSession(sess.session_id).reason, 'not_found');
  }
});

test('output limit ACK-only locks native occupancy even after output_limit_exceeded error', async (t) => {
  const fix = createFixtureBinary(t, { mode: 'output_limit_ack_only' });
  const provider = createCodexProvider({
    binaryPath: fix.binaryPath,
    policyVerifier: makeExactFixtureVerifier(fix),
    limits: { maxAssistantChars: 4, interruptTimeoutMs: 120 },
  });
  const brain = await startBrain({ provider, limits: { maxAssistantChars: 4 } });
  t.after(() => brain.close());

  const sess = JSON.parse((await httpRequest(brain.baseUrl, '/v1/sessions', { method: 'POST' })).text);
  await httpRequest(brain.baseUrl, `/v1/sessions/${sess.session_id}/turns`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ turn_id: 'ol1', text: 'long' }),
  });
  const sse = await httpRequest(brain.baseUrl, `/v1/sessions/${sess.session_id}/turns/ol1/events`);
  const terminal = parseSseFrames(sse.text).at(-1);
  assert.equal(terminal.event, 'turn.error');
  assert.equal(terminal.data.data.code, 'output_limit_exceeded');
  assert.equal(terminal.data.data.partial_length, 4);

  await new Promise((r) => setTimeout(r, 180));
  assert.equal(provider.getOccupancy().uncertain_sessions, 1);

  await httpRequest(brain.baseUrl, `/v1/sessions/${sess.session_id}/turns`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ turn_id: 'ol2', text: 'blocked' }),
  });
  await new Promise((r) => setTimeout(r, 40));
  const snap2 = JSON.parse(
    (await httpRequest(brain.baseUrl, `/v1/sessions/${sess.session_id}/turns/ol2`)).text,
  );
  assert.equal(snap2.status, 'error');
  assert.equal(snap2.error.code, 'turn_conflict');
  assert.equal(fix.readMeta().filter((m) => m.event === 'turn_start').length, 1);
});

test('immediate close during version probe/start and repeat close reap children and clean owned cwd', async (t) => {
  // Immediate close during hanging --version probe.
  {
    const fix = createFixtureBinary(t, { versionHang: true });
    const sup = createCodexSupervisor({
      binaryPath: fix.binaryPath,
      limits: { versionTimeoutMs: 5000, stopTimeoutMs: 150, killTimeoutMs: 300 },
    });
    const probeP = sup.probeVersion().then(
      () => ({ ok: true }),
      (err) => ({ ok: false, err }),
    );
    const probeMeta = await fix.waitForMeta((m) => m.event === 'version_probe', 2000);
    assert.ok(probeMeta);

    const [close1, close2, probeRes] = await Promise.all([
      sup.close(),
      sup.close(),
      probeP,
    ]);
    assert.equal(close1.closed, true);
    assert.equal(close1.exited, true);
    assert.equal(close1.cwd_removed, true);
    assert.equal(close2.closed, true);
    assert.equal(close2.exited, true);
    assert.equal(close2.cwd_removed, true);

    assert.equal(probeRes.ok, false);
    assert.equal(probeRes.err.code, 'provider_unavailable');
    assert.equal(probeRes.err.reason, 'supervisor_closed');
    const close3 = await sup.close();
    assert.equal(close3.closed, true);
    assert.equal(close3.cwd_removed, true);
    assert.equal(sup.state, 'closed');
    assert.equal(isPidAlive(probeMeta.pid), false);
  }

  // Immediate close during start() while --version probe is hanging.
  {
    const fix = createFixtureBinary(t, { versionHang: true });
    const sup = createCodexSupervisor({
      binaryPath: fix.binaryPath,
      policyVerifier: makeExactFixtureVerifier(fix),
      limits: { versionTimeoutMs: 5000, stopTimeoutMs: 150, killTimeoutMs: 300 },
    });
    const startP = sup.start().then(
      () => ({ ok: true }),
      (err) => ({ ok: false, err }),
    );
    const probeMeta = await fix.waitForMeta((m) => m.event === 'version_probe', 2000);
    assert.ok(probeMeta);

    const [close1, close2, startRes] = await Promise.all([
      sup.close(),
      sup.close(),
      startP,
    ]);
    assert.equal(close1.closed, true);
    assert.equal(close1.exited, true);
    assert.equal(close1.cwd_removed, true);
    assert.equal(close2.cwd_removed, true);

    assert.equal(startRes.ok, false);
    assert.equal(startRes.err.code, 'provider_unavailable');
    assert.equal(sup.state, 'closed');
    assert.equal(isPidAlive(probeMeta.pid), false);
    assert.equal(fix.readMeta().some((m) => m.event === 'spawn'), false);
  }

  // Immediate close synchronously during app-server spawn inside start() + repeat close.
  {
    const fix = createFixtureBinary(t, { mode: 'hang_start', ignoreSigterm: true });
    let capturedCwd = null;
    let capturedChild = null;
    let closeP = null;

    const sup = createCodexSupervisor({
      binaryPath: fix.binaryPath,
      policyVerifier: makeExactFixtureVerifier(fix),
      limits: { startupTimeoutMs: 5000, stopTimeoutMs: 120, killTimeoutMs: 300 },
      spawnImpl(cmd, args, options) {
        const child = spawn(cmd, args, options);
        if (args[0] === 'app-server') {
          capturedCwd = options.cwd;
          capturedChild = child;
          closeP = sup.close();
        }
        return child;
      },
    });

    await assert.rejects(
      () => sup.start(),
      (err) => err.code === 'provider_unavailable',
    );
    assert.ok(capturedCwd);
    assert.ok(capturedChild);
    assert.ok(closeP);

    const close1 = await closeP;
    const close2 = await sup.close();
    assert.equal(close1.closed, true);
    assert.equal(close1.exited, true);
    assert.equal(close1.cwd_removed, true);
    assert.equal(close2.closed, true);
    assert.equal(close2.cwd_removed, true);
    assert.equal(sup.state, 'closed');
    assert.equal(fs.existsSync(capturedCwd), false);
    assert.equal(isPidAlive(capturedChild.pid), false);
  }
});

test('provider reconciles late terminal after ordinary interrupt ACK failure and timeout, then allows next turn', async (t) => {
  const cases = [
    {
      name: 'cancel_fail_late_interrupted',
      mode: 'cancel_fail',
      interruptTimeoutMs: 500,
      lateTerminalMs: 120,
      lateTerminalStatus: 'interrupted',
    },
    {
      name: 'cancel_timeout_late_interrupted',
      mode: 'cancel_ack_only',
      interruptTimeoutMs: 50,
      lateTerminalMs: 220,
      lateTerminalStatus: 'interrupted',
    },
  ];

  for (const tc of cases) {
    const fix = createFixtureBinary(t, {
      mode: tc.mode,
      lateTerminalMs: tc.lateTerminalMs,
      lateTerminalStatus: tc.lateTerminalStatus,
    });
    const provider = createCodexProvider({
      binaryPath: fix.binaryPath,
      policyVerifier: makeExactFixtureVerifier(fix),
      limits: { interruptTimeoutMs: tc.interruptTimeoutMs },
    });
    const brain = await startBrain({ provider });
    t.after(() => brain.close());

    const s1 = JSON.parse((await httpRequest(brain.baseUrl, '/v1/sessions', { method: 'POST' })).text);
    const s2 = JSON.parse((await httpRequest(brain.baseUrl, '/v1/sessions', { method: 'POST' })).text);

    await httpRequest(brain.baseUrl, `/v1/sessions/${s1.session_id}/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ turn_id: 't1', text: 'hold' }),
    });
    await fix.waitForMeta((m) => m.event === 'turn_start', 2000);
    await waitForCondition(async () => {
      const snap = JSON.parse(
        (await httpRequest(brain.baseUrl, `/v1/sessions/${s1.session_id}/turns/t1`)).text,
      );
      return snap.assistant_text === 'partial' ? snap : null;
    }, 2000);

    await httpRequest(brain.baseUrl, `/v1/sessions/${s1.session_id}/turns/t1/cancel`, { method: 'POST' });
    const uncertainOcc = await waitForCondition(() => {
      const occ = provider.getOccupancy();
      return occ.uncertain_sessions === 1 ? occ : null;
    }, 2000);
    assert.ok(uncertainOcc, `${tc.name}: expected uncertain occupancy before late terminal`);

    // Next turn on another session MUST be blocked while uncertain.
    await httpRequest(brain.baseUrl, `/v1/sessions/${s2.session_id}/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ turn_id: 'blocked', text: 'wait' }),
    });
    const blockedSnap = await waitForCondition(async () => {
      const snap = JSON.parse(
        (await httpRequest(brain.baseUrl, `/v1/sessions/${s2.session_id}/turns/blocked`)).text,
      );
      return snap.status !== 'running' ? snap : null;
    }, 2000);
    assert.equal(blockedSnap.status, 'error');
    assert.equal(blockedSnap.error.code, 'turn_conflict');
    assert.equal(fix.readMeta().filter((m) => m.event === 'turn_start').length, 1);

    // Late authoritative interrupted terminal clears uncertainty and permits next turn.
    const clearedOcc = await waitForCondition(() => {
      const occ = provider.getOccupancy();
      return !occ.occupied ? occ : null;
    }, 2000);
    assert.ok(clearedOcc, `${tc.name}: expected occupancy to clear after late terminal`);

    await httpRequest(brain.baseUrl, `/v1/sessions/${s1.session_id}/turns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ turn_id: 't2', text: 'after-late' }),
    });
    const sse2 = await httpRequest(brain.baseUrl, `/v1/sessions/${s1.session_id}/turns/t2/events`);
    assert.equal(parseSseFrames(sse2.text).at(-1).event, 'turn.completed');

    const turnStarts = fix.readMeta().filter((m) => m.event === 'turn_start');
    assert.equal(turnStarts.length, 2);
    assert.equal(turnStarts[0].thread_id, turnStarts[1].thread_id);

    await brain.close();
  }
});

test('fatal post-initialize bridge failure reaps alive child and cleans cwd without explicit provider close', async (t) => {
  const activeModes = [
    'malformed_on_turn',
    'oversize_on_turn',
    'stdout_end_on_turn',
  ];
  for (const mode of activeModes) {
    const fix = createFixtureBinary(t, { mode, oversizeBytes: 2048 });
    const bridgeEvents = [];
    let spawnMeta = null;
    const provider = createCodexProvider({
      binaryPath: fix.binaryPath,
      policyVerifier: makeExactFixtureVerifier(fix),
      limits: { maxLineBytes: 1024 },
      supervisorLimits: { stopTimeoutMs: 100, killTimeoutMs: 200 },
      onBridgeEvent: (ev) => bridgeEvents.push(ev),
    });
    t.after(() => {
      if (spawnMeta && isPidAlive(spawnMeta.pid)) {
        try {
          process.kill(spawnMeta.pid, 'SIGKILL');
        } catch {
          // Already exited.
        }
      }
      if (spawnMeta?.cwd && fs.existsSync(spawnMeta.cwd)) {
        fs.rmSync(spawnMeta.cwd, { recursive: true, force: true });
      }
    });

    await assert.rejects(
      () => provider.streamChat({
        sessionId: 'sess_fatal_active',
        turnId: 'turn_fatal_active',
        currentText: 'trigger',
        onDelta: () => {},
      }),
      (err) => err.code === 'provider_unavailable' && err.uncertain === true && err.cancellation_unknown === true,
    );

    spawnMeta = await fix.waitForMeta((m) => m.event === 'spawn', 1000);
    assert.ok(spawnMeta);

    // WITHOUT calling provider.close(), child must be reaped and owned cwd removed.
    const reaped = await waitForCondition(
      () => !isPidAlive(spawnMeta.pid) && !fs.existsSync(spawnMeta.cwd),
      2000,
    );
    assert.ok(reaped, `${mode}: child was not reaped or cwd not cleaned without explicit close`);
    assert.equal(bridgeEvents.some((e) => e.type === 'codex.transport_closed'), true);
    assert.equal(bridgeEvents.some((e) => e.type === 'codex.supervisor_cleanup'), true);

    // No auto-restart or replay.
    await assert.rejects(
      () => provider.streamChat({
        sessionId: 'sess_fatal_active',
        turnId: 'turn_after_fatal',
        currentText: 'retry',
        onDelta: () => {},
      }),
      (err) => err.code === 'provider_unavailable',
    );
    assert.equal(fix.readMeta().filter((m) => m.event === 'spawn').length, 1);
  }

  const idleModes = [
    'malformed_idle_after_turn',
    'oversize_idle_after_turn',
    'stdout_end_idle_after_turn',
  ];
  for (const mode of idleModes) {
    const fix = createFixtureBinary(t, { mode, oversizeBytes: 2048, idleFaultDelayMs: 30 });
    const bridgeEvents = [];
    let spawnMeta = null;
    const provider = createCodexProvider({
      binaryPath: fix.binaryPath,
      policyVerifier: makeExactFixtureVerifier(fix),
      limits: { maxLineBytes: 1024 },
      supervisorLimits: { stopTimeoutMs: 100, killTimeoutMs: 200 },
      onBridgeEvent: (ev) => bridgeEvents.push(ev),
    });
    t.after(() => {
      if (spawnMeta && isPidAlive(spawnMeta.pid)) {
        try {
          process.kill(spawnMeta.pid, 'SIGKILL');
        } catch {
          // Already exited.
        }
      }
      if (spawnMeta?.cwd && fs.existsSync(spawnMeta.cwd)) {
        fs.rmSync(spawnMeta.cwd, { recursive: true, force: true });
      }
    });

    // Turn 1 finishes cleanly so NO streamChat caller is active when fault fires.
    const telemetry = await provider.streamChat({
      sessionId: 'sess_fatal_idle',
      turnId: 'turn_ok',
      currentText: 'ok',
      onDelta: () => {},
    });
    assert.equal(telemetry.outcome, 'completed');

    spawnMeta = await fix.waitForMeta((m) => m.event === 'spawn', 1000);
    assert.ok(spawnMeta);

    const faultMeta = await fix.waitForMeta((m) => m.event === 'fatal_fault', 1000);
    assert.ok(faultMeta);

    // WITHOUT calling provider.close(), idle fatal closure must reap child and clean cwd.
    const reaped = await waitForCondition(
      () => bridgeEvents.some((e) => e.type === 'codex.supervisor_cleanup') &&
        !isPidAlive(spawnMeta.pid) &&
        !fs.existsSync(spawnMeta.cwd),
      2000,
    );
    assert.ok(reaped, `${mode}: idle child was not reaped or cwd not cleaned without explicit close`);
    assert.equal(bridgeEvents.some((e) => e.type === 'codex.transport_closed'), true);

    await assert.rejects(
      () => provider.streamChat({
        sessionId: 'sess_fatal_idle',
        turnId: 'turn_after_idle_fatal',
        currentText: 'retry',
        onDelta: () => {},
      }),
      (err) => err.code === 'provider_unavailable',
    );
    assert.equal(fix.readMeta().filter((m) => m.event === 'spawn').length, 1);
  }
});

test('fatal closure during initialize, explicit close reentrancy, and cleanup errors surface without deadlock', async (t) => {
  // Fatal malformed output during initialize reaps alive child without explicit close.
  {
    const fix = createFixtureBinary(t, { mode: 'malformed_on_init' });
    let spawnMeta = null;
    const provider = createCodexProvider({
      binaryPath: fix.binaryPath,
      policyVerifier: makeExactFixtureVerifier(fix),
      supervisorLimits: { stopTimeoutMs: 100, killTimeoutMs: 200 },
    });
    t.after(() => {
      if (spawnMeta && isPidAlive(spawnMeta.pid)) {
        try {
          process.kill(spawnMeta.pid, 'SIGKILL');
        } catch {
          // Already exited.
        }
      }
      if (spawnMeta?.cwd && fs.existsSync(spawnMeta.cwd)) {
        fs.rmSync(spawnMeta.cwd, { recursive: true, force: true });
      }
    });

    await assert.rejects(
      () => provider.streamChat({
        sessionId: 'sess_init_fault',
        turnId: 't_init_fault',
        currentText: 'hi',
        onDelta: () => {},
      }),
      (err) => err.code === 'provider_unavailable',
    );
    spawnMeta = await fix.waitForMeta((m) => m.event === 'spawn', 1000);
    assert.ok(spawnMeta);
    const reaped = await waitForCondition(
      () => !isPidAlive(spawnMeta.pid) && !fs.existsSync(spawnMeta.cwd),
      2000,
    );
    assert.ok(reaped);
    assert.equal(fix.readMeta().filter((m) => m.event === 'spawn').length, 1);
  }

  // Explicit close reentrancy during initialize emits one cleanup and does not deadlock.
  {
    const fix = createFixtureBinary(t, { mode: 'hang_start' });
    const bridgeEvents = [];
    let spawnMeta = null;
    const provider = createCodexProvider({
      binaryPath: fix.binaryPath,
      policyVerifier: makeExactFixtureVerifier(fix),
      supervisorLimits: { startupTimeoutMs: 5000, stopTimeoutMs: 100, killTimeoutMs: 200 },
      onBridgeEvent: (ev) => bridgeEvents.push(ev),
    });

    const streamP = provider.streamChat({
      sessionId: 'sess_close_init',
      turnId: 't_close_init',
      currentText: 'hi',
      onDelta: () => {},
    }).then(
      () => ({ ok: true }),
      (err) => ({ ok: false, err }),
    );
    spawnMeta = await fix.waitForMeta((m) => m.event === 'hang_start', 2000);
    assert.ok(spawnMeta);
    const spawnInfo = fix.readMeta().find((m) => m.event === 'spawn');
    assert.ok(spawnInfo);

    const [close1, close2, streamRes] = await Promise.all([
      provider.close(),
      provider.close(),
      streamP,
    ]);
    assert.equal(close1.closed, true);
    assert.equal(close1.exited, true);
    assert.equal(close1.cwd_removed, true);
    assert.equal(close2.closed, true);
    assert.equal(streamRes.ok, false);
    assert.equal(streamRes.err.code, 'provider_unavailable');
    assert.equal(bridgeEvents.filter((e) => e.type === 'codex.supervisor_cleanup').length, 1);
    assert.equal(isPidAlive(spawnInfo.pid), false);
    assert.equal(fs.existsSync(spawnInfo.cwd), false);
  }

  // Idle fatal closure hitting providerCloseTimeoutMs surfaces cleanup error on event and explicit close().
  {
    const fix = createFixtureBinary(t, {
      mode: 'malformed_idle_after_turn',
      ignoreSigterm: true,
      idleFaultDelayMs: 30,
    });
    const bridgeEvents = [];
    let capturedChild = null;
    let capturedCwd = null;
    const provider = createCodexProvider({
      binaryPath: fix.binaryPath,
      policyVerifier: makeExactFixtureVerifier(fix),
      limits: { providerCloseTimeoutMs: 40 },
      supervisorLimits: { stopTimeoutMs: 400, killTimeoutMs: 400 },
      onBridgeEvent: (ev) => bridgeEvents.push(ev),
      spawnImpl(cmd, args, options) {
        const child = spawn(cmd, args, options);
        if (args[0] === 'app-server') {
          capturedChild = child;
          capturedCwd = options.cwd;
        }
        return child;
      },
    });
    t.after(() => {
      if (capturedChild && isPidAlive(capturedChild.pid)) {
        try {
          process.kill(capturedChild.pid, 'SIGKILL');
        } catch {
          // Already exited.
        }
      }
      if (capturedCwd && fs.existsSync(capturedCwd)) {
        fs.rmSync(capturedCwd, { recursive: true, force: true });
      }
    });

    await provider.streamChat({
      sessionId: 'sess_cleanup_err',
      turnId: 't_ok',
      currentText: 'ok',
      onDelta: () => {},
    });

    const cleanupErrEvent = await waitForCondition(
      () => bridgeEvents.find((e) => e.type === 'codex.supervisor_cleanup_error'),
      2000,
    );
    assert.ok(cleanupErrEvent);
    assert.equal(cleanupErrEvent.data.reason, 'close_timeout');
    assert.equal(cleanupErrEvent.data.timed_out, true);

    await assert.rejects(
      () => provider.close(),
      (err) => err.code === 'provider_unavailable' && err.reason === 'close_timeout',
    );
  }
});
