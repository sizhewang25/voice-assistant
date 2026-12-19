import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createJsonlFrameDecoder,
  encodeJsonlFrame,
} from '../src/codex/framing.mjs';
import {
  ALLOWED_NOTIFICATION_METHODS,
  ALLOWED_REQUEST_METHODS,
  KNOWN_SERVER_REQUEST_METHODS,
  assertAllowedNotificationMethod,
  assertAllowedRequestMethod,
  buildInitializeParams,
  buildServerRequestDenial,
  buildThreadResumeParams,
  buildThreadStartParams,
  buildTurnInterruptParams,
  buildTurnStartParams,
  classifyUnsupportedToolEvent,
  normalizeRateLimitSnapshot,
  normalizeTurnError,
} from '../src/codex/protocol.mjs';

test('framing decodes split multi-byte UTF-8 and CRLF across arbitrary chunks', () => {
  const decoder = createJsonlFrameDecoder({ maxLineBytes: 1024 });
  const msg1 = {
    method: 'item/agentMessage/delta',
    params: { threadId: 'thr_1', turnId: 'trn_1', itemId: 'item_1', delta: 'héllo 👋 你好' },
  };
  const msg2 = {
    id: 1,
    result: { ok: true },
  };
  const raw = Buffer.from(
    `${JSON.stringify(msg1)}\r\n\n   \r\n${JSON.stringify(msg2)}\n`,
    'utf8',
  );

  // Feed 1 byte at a time so every multi-byte UTF-8 sequence and CRLF is split.
  const decoded = [];
  for (let i = 0; i < raw.byteLength; i += 1) {
    decoded.push(...decoder.push(raw.subarray(i, i + 1)));
  }
  decoded.push(...decoder.finish());

  assert.deepEqual(decoded, [msg1, msg2]);
});

test('framing rejects malformed JSON, non-object JSON, invalid UTF-8, oversize, and partial final lines', () => {
  {
    const d = createJsonlFrameDecoder({ maxLineBytes: 128 });
    assert.throws(
      () => d.push(Buffer.from('{not valid json}\n', 'utf8')),
      (err) => err.frameReason === 'malformed_json',
    );
  }
  {
    const d = createJsonlFrameDecoder({ maxLineBytes: 128 });
    assert.throws(
      () => d.push(Buffer.from('[1,2,3]\n', 'utf8')),
      (err) => err.frameReason === 'non_object',
    );
  }
  {
    const d = createJsonlFrameDecoder({ maxLineBytes: 128 });
    assert.throws(
      () => d.push(Buffer.from('"string"\n', 'utf8')),
      (err) => err.frameReason === 'non_object',
    );
  }
  {
    const d = createJsonlFrameDecoder({ maxLineBytes: 128 });
    assert.throws(
      () => d.push(Buffer.from('null\n', 'utf8')),
      (err) => err.frameReason === 'non_object',
    );
  }
  {
    const d = createJsonlFrameDecoder({ maxLineBytes: 128 });
    assert.throws(
      () => d.push(Buffer.from([0x7b, 0xff, 0x7d, 0x0a])),
      (err) => err.frameReason === 'invalid_utf8',
    );
  }
  {
    const d = createJsonlFrameDecoder({ maxLineBytes: 16 });
    assert.throws(
      () => d.push(Buffer.from('{"a":"0123456789abcdef"}', 'utf8')),
      (err) => err.frameReason === 'oversize_frame',
    );
  }
  {
    // Exact limit with CRLF must pass; 1 byte over must fail.
    const d = createJsonlFrameDecoder({ maxLineBytes: 10 });
    const exact = d.push(Buffer.from('{"a":1234}\r\n', 'utf8'));
    assert.deepEqual(exact, [{ a: 1234 }]);
    const d2 = createJsonlFrameDecoder({ maxLineBytes: 10 });
    assert.throws(
      () => d2.push(Buffer.from('{"a":12345}\r\n', 'utf8')),
      (err) => err.frameReason === 'oversize_frame',
    );
  }
  {
    // Split CR at maxLineBytes + 1 followed by LF must pass.
    const d = createJsonlFrameDecoder({ maxLineBytes: 10 });
    assert.deepEqual(d.push(Buffer.from('{"a":1234}\r', 'utf8')), []);
    assert.deepEqual(d.push(Buffer.from('\n', 'utf8')), [{ a: 1234 }]);
  }
  {
    const d = createJsonlFrameDecoder({ maxLineBytes: 128 });
    assert.deepEqual(d.push(Buffer.from('{"id":1,"res', 'utf8')), []);
    assert.throws(
      () => d.finish(),
      (err) => err.frameReason === 'partial_frame',
    );
  }
});

test('encodeJsonlFrame enforces object type and byte cap', () => {
  assert.equal(encodeJsonlFrame({ method: 'initialized' }, 64), '{"method":"initialized"}\n');
  assert.throws(() => encodeJsonlFrame(['nope'], 64));
  assert.throws(
    () => encodeJsonlFrame({ text: 'x'.repeat(100) }, 32),
    (err) => err.code === 'history_limit_exceeded',
  );
});

test('protocol allowlist blocks disallowed methods, resists export mutation, and reconstructs narrow params', () => {
  assert.equal(Array.isArray(ALLOWED_REQUEST_METHODS), true);
  assert.equal(ALLOWED_REQUEST_METHODS instanceof Set, false);
  assert.equal(Object.isFrozen(ALLOWED_REQUEST_METHODS), true);
  assert.equal(Array.isArray(ALLOWED_NOTIFICATION_METHODS), true);
  assert.equal(ALLOWED_NOTIFICATION_METHODS instanceof Set, false);
  assert.equal(Object.isFrozen(ALLOWED_NOTIFICATION_METHODS), true);
  assert.equal(Array.isArray(KNOWN_SERVER_REQUEST_METHODS), true);
  assert.equal(KNOWN_SERVER_REQUEST_METHODS instanceof Set, false);
  assert.equal(Object.isFrozen(KNOWN_SERVER_REQUEST_METHODS), true);

  assert.deepEqual(
    Array.from(ALLOWED_REQUEST_METHODS).sort(),
    ['initialize', 'thread/resume', 'thread/start', 'turn/interrupt', 'turn/start'],
  );
  assert.deepEqual(Array.from(ALLOWED_NOTIFICATION_METHODS), ['initialized']);

  // Attempt mutating exported allowlists via array and Set methods.
  assert.throws(() => ALLOWED_REQUEST_METHODS.push('command/exec'), TypeError);
  assert.throws(() => { ALLOWED_REQUEST_METHODS[0] = 'config/value/write'; }, TypeError);
  assert.throws(() => ALLOWED_REQUEST_METHODS.splice(0, 1), TypeError);
  assert.throws(() => { ALLOWED_REQUEST_METHODS.length = 0; }, TypeError);
  assert.throws(() => Set.prototype.add.call(ALLOWED_REQUEST_METHODS, 'command/exec'), TypeError);
  assert.throws(() => Set.prototype.delete.call(ALLOWED_REQUEST_METHODS, 'initialize'), TypeError);

  assert.throws(() => ALLOWED_NOTIFICATION_METHODS.push('command/exec'), TypeError);
  assert.throws(() => { ALLOWED_NOTIFICATION_METHODS[0] = 'account/updated'; }, TypeError);
  assert.throws(() => ALLOWED_NOTIFICATION_METHODS.pop(), TypeError);
  assert.throws(() => Set.prototype.add.call(ALLOWED_NOTIFICATION_METHODS, 'account/updated'), TypeError);
  assert.throws(() => Set.prototype.delete.call(ALLOWED_NOTIFICATION_METHODS, 'initialized'), TypeError);

  assert.throws(() => KNOWN_SERVER_REQUEST_METHODS.push('custom/exec'), TypeError);
  assert.throws(() => Set.prototype.add.call(KNOWN_SERVER_REQUEST_METHODS, 'custom/exec'), TypeError);

  assert.deepEqual(
    Array.from(ALLOWED_REQUEST_METHODS).sort(),
    ['initialize', 'thread/resume', 'thread/start', 'turn/interrupt', 'turn/start'],
  );
  assert.deepEqual(Array.from(ALLOWED_NOTIFICATION_METHODS), ['initialized']);

  for (const allowed of ALLOWED_REQUEST_METHODS) {
    assert.doesNotThrow(() => assertAllowedRequestMethod(allowed));
  }
  assert.doesNotThrow(() => assertAllowedNotificationMethod('initialized'));

  for (const denied of [
    'account/read',
    'account/login/start',
    'config/value/write',
    'config/batchWrite',
    'command/exec',
    'thread/shellCommand',
    'mcpServer/oauth/login',
    'turn/steer',
  ]) {
    assert.throws(
      () => assertAllowedRequestMethod(denied),
      (err) => err.code === 'invalid_request',
    );
    assert.throws(
      () => assertAllowedNotificationMethod(denied),
      (err) => err.code === 'invalid_request',
    );
  }

  // No guessed no-tools switches, no caller config/cwd/policy fields.
  assert.deepEqual(buildThreadStartParams(), {});
  assert.deepEqual(buildThreadResumeParams('thr_1'), { threadId: 'thr_1' });
  assert.deepEqual(
    buildTurnStartParams('thr_1', '  hello  ', 100),
    { threadId: 'thr_1', input: [{ type: 'text', text: 'hello' }] },
  );
  assert.deepEqual(
    buildTurnInterruptParams('thr_1', 'trn_1'),
    { threadId: 'thr_1', turnId: 'trn_1' },
  );
  assert.deepEqual(
    buildInitializeParams({ name: 'brain', version: '0.1.0' }),
    { clientInfo: { name: 'brain', version: '0.1.0' } },
  );
  assert.throws(
    () => buildInitializeParams({ name: 'brain', version: '0.1.0', capabilities: { experimentalApi: true } }),
    (err) => err.code === 'invalid_request',
  );
  assert.throws(
    () => buildTurnStartParams('thr_1', 'x'.repeat(20), 10),
    (err) => err.code === 'history_limit_exceeded',
  );
});

test('error, quota, rateLimit, tool item, and server-request helpers sanitize private fields', () => {
  const rateErr = normalizeTurnError({
    codexErrorInfo: 'rateLimitExceeded',
    message: 'private org_secret_123 hit limit',
    additionalDetails: '/Users/private/token',
  });
  assert.equal(rateErr.code, 'rate_limited');
  assert.equal(rateErr.retryable, true);
  assert.equal(rateErr.quota, true);
  assert.equal(rateErr.outcome, 'upstream_error');
  assert.equal(JSON.stringify(rateErr).includes('org_secret_123'), false);
  assert.equal(JSON.stringify(rateErr).includes('/Users/private'), false);

  const usageErr = normalizeTurnError({
    codexErrorInfo: 'usageLimitExceeded',
    message: 'private quota body',
  });
  assert.equal(usageErr.code, 'rate_limited');
  assert.equal(usageErr.retryable, false);
  assert.equal(usageErr.reason, 'usage_limit_exceeded');

  const unauthErr = normalizeTurnError({
    codexErrorInfo: 'unauthorized',
    message: 'bearer sk-secret',
  });
  assert.equal(unauthErr.code, 'auth_not_configured');
  assert.equal(unauthErr.outcome, 'auth_not_configured');
  assert.equal(JSON.stringify(unauthErr).includes('sk-secret'), false);

  const rl = normalizeRateLimitSnapshot({
    rateLimits: {
      limitId: 'secret-limit-id',
      limitName: 'Private Enterprise Tier',
      planType: 'enterprise',
      rateLimitReachedType: 'rate_limit_reached',
      spendControlReached: false,
      primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1734600000 },
      secondary: { usedPercent: 42, windowDurationMins: 10080, resetsAt: 1735000000 },
      credits: { hasCredits: false, unlimited: false, balance: '99.99' },
    },
  });
  assert.equal(rl.limit_reached, true);
  assert.equal(rl.limit_type, 'rate_limit_reached');
  assert.deepEqual(rl.primary, { used_percent: 100, window_duration_mins: 300, resets_at: 1734600000 });
  assert.deepEqual(rl.credits, { has_credits: false, unlimited: false });
  assert.equal(JSON.stringify(rl).includes('secret-limit-id'), false);
  assert.equal(JSON.stringify(rl).includes('99.99'), false);
  assert.equal(JSON.stringify(rl).includes('enterprise'), false);

  const toolEvent = classifyUnsupportedToolEvent('item/started', {
    threadId: 'thr_1',
    turnId: 'trn_1',
    item: {
      id: 'cmd_1',
      type: 'commandExecution',
      command: 'cat ~/.ssh/id_rsa',
      cwd: '/Users/secret',
      commandActions: [],
      status: 'inProgress',
    },
  });
  assert.equal(toolEvent.item_type, 'commandExecution');
  assert.equal(toolEvent.upstream_prevention_proven, false);
  assert.equal(JSON.stringify(toolEvent).includes('id_rsa'), false);
  assert.equal(JSON.stringify(toolEvent).includes('/Users/secret'), false);

  const denial = buildServerRequestDenial({
    id: 'srv-1',
    method: 'item/commandExecution/requestApproval',
    params: { command: 'rm -rf /' },
  });
  assert.equal(denial.safeMethod, 'item/commandExecution/requestApproval');
  assert.equal(denial.response.id, 'srv-1');
  assert.equal(typeof denial.response.error.code, 'number');
  assert.equal(buildServerRequestDenial({ id: { bad: true }, method: 'item/tool/call' }), null);
});
