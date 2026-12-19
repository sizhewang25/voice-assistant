#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import process from 'node:process';
import readline from 'node:readline';

function sha256OrNull(value) {
  if (typeof value !== 'string') {
    return null;
  }
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function parseFixtureArgs(rawArgs) {
  const opts = {
    mode: 'normal',
    version: 'codex-cli 0.178.0-alpha.5',
    versionHang: false,
    versionFloodBytes: 0,
    versionExitCode: 0,
    ignoreSigterm: false,
    cancelDelayMs: 60,
    lateTerminalMs: 0,
    lateTerminalStatus: 'interrupted',
    oversizeBytes: 2048,
    idleFaultDelayMs: 30,
    metaFile: null,
  };
  const forwarded = [];
  let inForwarded = false;

  for (const arg of rawArgs) {
    if (!inForwarded && arg.startsWith('--fixture-')) {
      if (arg.startsWith('--fixture-mode=')) {
        opts.mode = arg.slice('--fixture-mode='.length);
      } else if (arg.startsWith('--fixture-version=')) {
        opts.version = arg.slice('--fixture-version='.length);
      } else if (arg === '--fixture-version-hang') {
        opts.versionHang = true;
      } else if (arg.startsWith('--fixture-version-flood=')) {
        opts.versionFloodBytes = Number.parseInt(arg.slice('--fixture-version-flood='.length), 10) || 0;
      } else if (arg.startsWith('--fixture-version-exit=')) {
        opts.versionExitCode = Number.parseInt(arg.slice('--fixture-version-exit='.length), 10) || 1;
      } else if (arg === '--fixture-ignore-sigterm') {
        opts.ignoreSigterm = true;
      } else if (arg.startsWith('--fixture-cancel-delay-ms=')) {
        opts.cancelDelayMs = Number.parseInt(arg.slice('--fixture-cancel-delay-ms='.length), 10) || 0;
      } else if (arg.startsWith('--fixture-late-terminal-ms=')) {
        opts.lateTerminalMs = Number.parseInt(arg.slice('--fixture-late-terminal-ms='.length), 10) || 0;
      } else if (arg.startsWith('--fixture-late-terminal-status=')) {
        opts.lateTerminalStatus = arg.slice('--fixture-late-terminal-status='.length);
      } else if (arg.startsWith('--fixture-oversize-bytes=')) {
        opts.oversizeBytes = Number.parseInt(arg.slice('--fixture-oversize-bytes='.length), 10) || 2048;
      } else if (arg.startsWith('--fixture-idle-fault-delay-ms=')) {
        opts.idleFaultDelayMs = Number.parseInt(arg.slice('--fixture-idle-fault-delay-ms='.length), 10) || 30;
      } else if (arg.startsWith('--fixture-meta-file=')) {
        opts.metaFile = arg.slice('--fixture-meta-file='.length);
      }
      continue;
    }
    inForwarded = true;
    forwarded.push(arg);
  }

  return { opts, forwarded };
}

function makeLogMeta(metaFile) {
  return (record) => {
    if (!metaFile) {
      return;
    }
    try {
      fs.appendFileSync(metaFile, `${JSON.stringify(record)}\n`, 'utf8');
    } catch {
      // Synthetic metadata logging must not break stdio protocol flow.
    }
  };
}

function sendFrame(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function makeTurn(id, status = 'inProgress', error = null) {
  return { id, items: [], status, error };
}

function makeThreadResponse(threadId, cwd) {
  return {
    approvalPolicy: 'on-request',
    approvalsReviewer: 'user',
    cwd,
    model: 'fixture-model',
    modelProvider: 'fixture',
    sandbox: { type: 'readOnly', networkAccess: false },
    thread: {
      id: threadId,
      cliVersion: '0.178.0-alpha.5',
      createdAt: 1734600000,
      cwd,
      ephemeral: true,
      modelProvider: 'fixture',
      preview: '',
      projectId: null,
      sessionId: 'fixture_sess',
      source: 'appServer',
      status: { type: 'idle' },
      turns: [],
      updatedAt: 1734600000,
    },
  };
}

function main() {
  const { opts, forwarded } = parseFixtureArgs(process.argv.slice(2));
  const logMeta = makeLogMeta(opts.metaFile);
  const cwd = process.cwd();
  const homeHash = sha256OrNull(process.env.HOME);
  const codexHomeHash = sha256OrNull(process.env.CODEX_HOME);

  if (opts.ignoreSigterm) {
    process.on('SIGTERM', () => {
      logMeta({ event: 'sigterm_ignored', pid: process.pid });
    });
  } else {
    process.on('SIGTERM', () => {
      logMeta({ event: 'sigterm_received', pid: process.pid });
      process.exit(0);
    });
  }

  // Exact --version probe mode.
  if (forwarded.length === 1 && forwarded[0] === '--version') {
    logMeta({
      event: 'version_probe',
      pid: process.pid,
      argv: forwarded,
      cwd,
      home_hash: homeHash,
      codex_home_hash: codexHomeHash,
    });
    if (opts.versionHang) {
      setInterval(() => {}, 1000);
      return;
    }
    if (opts.versionFloodBytes > 0) {
      process.stdout.write('x'.repeat(opts.versionFloodBytes));
      return;
    }
    if (opts.versionExitCode !== 0) {
      process.stderr.write('synthetic version error\n');
      process.exit(opts.versionExitCode);
      return;
    }
    process.stdout.write(`${opts.version}\n`);
    process.exit(0);
    return;
  }

  // Exact app-server stdio mode only.
  if (
    forwarded.length !== 3 ||
    forwarded[0] !== 'app-server' ||
    forwarded[1] !== '--listen' ||
    forwarded[2] !== 'stdio://'
  ) {
    logMeta({ event: 'unexpected_argv', pid: process.pid, argv: forwarded });
    process.exit(2);
    return;
  }

  let cwdEntryCount = 0;
  try {
    cwdEntryCount = fs.readdirSync(cwd).length;
  } catch {
    cwdEntryCount = -1;
  }

  logMeta({
    event: 'spawn',
    pid: process.pid,
    argv: forwarded,
    cwd,
    cwd_entry_count: cwdEntryCount,
    home_hash: homeHash,
    codex_home_hash: codexHomeHash,
    home_equals_cwd: process.env.HOME === cwd,
    codex_home_equals_cwd: process.env.CODEX_HOME === cwd,
  });

  if (opts.mode === 'exit_on_start') {
    process.exit(1);
    return;
  }

  let threadCounter = 0;
  let turnCounter = 0;
  const activeTurns = new Map(); // turnId -> { threadId, timers: [] }

  const clearTurnTimers = (turnId) => {
    const entry = activeTurns.get(turnId);
    if (!entry) {
      return;
    }
    for (const timer of entry.timers) {
      clearTimeout(timer);
    }
    entry.timers.length = 0;
  };

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  const keepAliveOnStdinClose = opts.ignoreSigterm ||
    opts.mode === 'malformed_on_init' ||
    opts.mode === 'malformed_on_turn' ||
    opts.mode === 'oversize_on_turn' ||
    opts.mode === 'stdout_end_on_turn' ||
    opts.mode === 'malformed_idle_after_turn' ||
    opts.mode === 'oversize_idle_after_turn' ||
    opts.mode === 'stdout_end_idle_after_turn';

  const emitFatalTransportFault = (kind) => {
    logMeta({ event: 'fatal_fault', kind, pid: process.pid });
    if (kind === 'malformed') {
      process.stdout.write('malformed JSON\n');
    } else if (kind === 'oversize') {
      process.stdout.write(`${'x'.repeat(opts.oversizeBytes)}\n`);
    } else if (kind === 'stdout_end') {
      try {
        process.stdout.destroy();
      } catch {
        // Ignore destroy errors and still close fd 1 below.
      } finally {
        try {
          fs.closeSync(1);
        } catch {
          // Ignore if stdout fd is already closed.
        }
      }
    }
  };

  if (keepAliveOnStdinClose) {
    // Keep the process alive independently so supervisor teardown/reaping is exercised deterministically.
    setInterval(() => {}, 1000);
  }

  rl.on('close', () => {
    for (const turnId of activeTurns.keys()) {
      clearTurnTimers(turnId);
    }
    if (keepAliveOnStdinClose) {
      return;
    }
    process.exit(0);
  });

  rl.on('line', (rawLine) => {
    if (!rawLine.trim()) {
      return;
    }
    let frame;
    try {
      frame = JSON.parse(rawLine);
    } catch {
      return;
    }

    // Response to server-initiated request.
    if (!('method' in frame) && 'id' in frame && ('error' in frame || 'result' in frame)) {
      logMeta({
        event: 'server_request_reply',
        id: frame.id,
        error_code: frame.error?.code ?? null,
      });
      return;
    }

    if (frame.method === 'initialize') {
      if (opts.mode === 'hang_start') {
        logMeta({ event: 'hang_start', pid: process.pid });
        return;
      }
      if (opts.mode === 'malformed_on_init') {
        emitFatalTransportFault('malformed');
        return;
      }
      sendFrame({
        id: frame.id,
        result: {
          codexHome: '/synthetic/never-expose',
          platformFamily: 'unix',
          platformOs: process.platform,
          userAgent: 'codex-fixture/0.178.0-alpha.5',
        },
      });
      return;
    }

    if (frame.method === 'initialized') {
      logMeta({ event: 'initialized', pid: process.pid });
      return;
    }

    if (frame.method === 'thread/start') {
      threadCounter += 1;
      const threadId = `thr_fix_${threadCounter}`;
      logMeta({ event: 'thread_start', thread_id: threadId });
      sendFrame({ id: frame.id, result: makeThreadResponse(threadId, cwd) });
      return;
    }

    if (frame.method === 'thread/resume') {
      const threadId = frame.params?.threadId ?? 'thr_resumed';
      logMeta({ event: 'thread_resume', thread_id: threadId });
      sendFrame({ id: frame.id, result: makeThreadResponse(threadId, cwd) });
      return;
    }

    if (frame.method === 'turn/start') {
      const threadId = frame.params?.threadId;
      const input = Array.isArray(frame.params?.input) ? frame.params.input : [];
      const firstText = input[0]?.type === 'text' && typeof input[0].text === 'string'
        ? input[0].text
        : '';
      turnCounter += 1;
      const turnId = `trn_fix_${turnCounter}`;
      const entry = { threadId, timers: [] };
      activeTurns.set(turnId, entry);

      logMeta({
        event: 'turn_start',
        thread_id: threadId,
        turn_id: turnId,
        input_count: input.length,
        input_types: input.map((item) => item?.type ?? 'unknown'),
        text_len: firstText.length,
        text_sha256: sha256OrNull(firstText),
      });

      if (opts.mode === 'turn_start_timeout') {
        // Intentionally never respond to turn/start.
        return;
      }

      if (opts.mode === 'malformed_on_turn') {
        emitFatalTransportFault('malformed');
        return;
      }

      if (opts.mode === 'oversize_on_turn') {
        emitFatalTransportFault('oversize');
        return;
      }

      if (opts.mode === 'stdout_end_on_turn') {
        emitFatalTransportFault('stdout_end');
        return;
      }

      sendFrame({ id: frame.id, result: { turn: makeTurn(turnId, 'inProgress') } });
      sendFrame({ method: 'turn/started', params: { threadId, turn: makeTurn(turnId, 'inProgress') } });

      if (opts.mode === 'quota_fail') {
        sendFrame({
          method: 'error',
          params: {
            threadId,
            turnId,
            willRetry: false,
            error: {
              codexErrorInfo: 'usageLimitExceeded',
              message: 'synthetic_private_billing_secret',
            },
          },
        });
        activeTurns.delete(turnId);
        return;
      }

      if (opts.mode === 'retry_then_complete') {
        sendFrame({
          method: 'error',
          params: {
            threadId,
            turnId,
            willRetry: true,
            error: { codexErrorInfo: 'rateLimitExceeded', message: 'synthetic_retry_secret' },
          },
        });
        sendFrame({
          method: 'account/rateLimits/updated',
          params: {
            rateLimits: {
              planType: 'synthetic_private_plan',
              rateLimitReachedType: 'rate_limit_reached',
              primary: { usedPercent: 80, windowDurationMins: 60, resetsAt: 1734600000 },
            },
          },
        });
        sendFrame({
          method: 'item/agentMessage/delta',
          params: { threadId, turnId, itemId: `m_${turnCounter}`, delta: 'recovered' },
        });
        sendFrame({
          method: 'turn/completed',
          params: { threadId, turn: makeTurn(turnId, 'completed') },
        });
        activeTurns.delete(turnId);
        return;
      }

      if (opts.mode === 'empty_output') {
        sendFrame({
          method: 'turn/completed',
          params: { threadId, turn: makeTurn(turnId, 'completed') },
        });
        activeTurns.delete(turnId);
        return;
      }

      if (opts.mode === 'crash_mid_turn') {
        sendFrame({
          method: 'item/agentMessage/delta',
          params: { threadId, turnId, itemId: `m_${turnCounter}`, delta: 'before-crash' },
        });
        const t = setTimeout(() => {
          process.exit(42);
        }, 20);
        entry.timers.push(t);
        return;
      }

      if (
        opts.mode === 'cancel_wait_terminal' ||
        opts.mode === 'cancel_ack_only' ||
        opts.mode === 'cancel_fail'
      ) {
        sendFrame({
          method: 'item/agentMessage/delta',
          params: { threadId, turnId, itemId: `m_${turnCounter}`, delta: 'partial' },
        });
        if (turnCounter > 1 && (opts.mode === 'cancel_wait_terminal' || opts.lateTerminalMs > 0)) {
          sendFrame({
            method: 'item/agentMessage/delta',
            params: { threadId, turnId, itemId: `m_${turnCounter}`, delta: '-next' },
          });
          sendFrame({
            method: 'turn/completed',
            params: { threadId, turn: makeTurn(turnId, 'completed') },
          });
          activeTurns.delete(turnId);
        }
        return;
      }

      if (opts.mode === 'output_limit_ack_only') {
        sendFrame({
          method: 'item/agentMessage/delta',
          params: { threadId, turnId, itemId: `m_${turnCounter}`, delta: '0123456789ABCDEF' },
        });
        return;
      }

      if (opts.mode === 'server_request_and_tool') {
        sendFrame({
          id: 'srv_tool_1',
          method: 'item/tool/call',
          params: { secret: 'do_not_expose' },
        });
        sendFrame({
          method: 'item/started',
          params: {
            threadId,
            turnId,
            item: {
              id: 'mcp_1',
              type: 'mcpToolCall',
              server: 'synthetic',
              tool: 'noop',
              status: 'inProgress',
            },
          },
        });
        sendFrame({
          method: 'item/agentMessage/delta',
          params: { threadId, turnId, itemId: `m_${turnCounter}`, delta: 'safe-reply' },
        });
        sendFrame({
          method: 'turn/completed',
          params: { threadId, turn: makeTurn(turnId, 'completed') },
        });
        activeTurns.delete(turnId);
        return;
      }

      // Default normal mode: stream synthetic reply reflecting turn number and new input length only.
      sendFrame({
        method: 'item/agentMessage/delta',
        params: { threadId, turnId, itemId: `m_${turnCounter}`, delta: `reply#${turnCounter}:` },
      });
      sendFrame({
        method: 'item/agentMessage/delta',
        params: { threadId, turnId, itemId: `m_${turnCounter}`, delta: `len=${firstText.length}` },
      });
      sendFrame({
        method: 'turn/completed',
        params: { threadId, turn: makeTurn(turnId, 'completed') },
      });
      activeTurns.delete(turnId);

      if (opts.mode === 'malformed_idle_after_turn') {
        setTimeout(() => emitFatalTransportFault('malformed'), opts.idleFaultDelayMs);
      } else if (opts.mode === 'oversize_idle_after_turn') {
        setTimeout(() => emitFatalTransportFault('oversize'), opts.idleFaultDelayMs);
      } else if (opts.mode === 'stdout_end_idle_after_turn') {
        setTimeout(() => emitFatalTransportFault('stdout_end'), opts.idleFaultDelayMs);
      }
      return;
    }

    if (frame.method === 'turn/interrupt') {
      const threadId = frame.params?.threadId;
      const turnId = frame.params?.turnId;
      logMeta({ event: 'interrupt', thread_id: threadId, turn_id: turnId });

      const scheduleLateTerminal = (delayMs, status) => {
        const timer = setTimeout(() => {
          clearTurnTimers(turnId);
          activeTurns.delete(turnId);
          const err = status === 'failed'
            ? { codexErrorInfo: 'internalServerError', message: 'synthetic_late_fail' }
            : null;
          sendFrame({
            method: 'turn/completed',
            params: { threadId, turn: makeTurn(turnId, status, err) },
          });
        }, delayMs);
        const entry = activeTurns.get(turnId);
        if (entry) {
          entry.timers.push(timer);
        }
      };

      if (opts.mode === 'cancel_fail') {
        sendFrame({
          id: frame.id,
          error: { code: -32603, message: 'synthetic interrupt failure' },
        });
        if (opts.lateTerminalMs > 0) {
          scheduleLateTerminal(opts.lateTerminalMs, opts.lateTerminalStatus);
        }
        return;
      }

      // Always send ACK first.
      sendFrame({ id: frame.id, result: {} });

      if (opts.mode === 'cancel_ack_only' || opts.mode === 'output_limit_ack_only') {
        if (opts.mode === 'cancel_ack_only' && opts.lateTerminalMs > 0) {
          scheduleLateTerminal(opts.lateTerminalMs, opts.lateTerminalStatus);
        }
        // Otherwise deliberately do NOT send turn/completed.
        return;
      }

      scheduleLateTerminal(opts.cancelDelayMs, 'interrupted');
    }
  });
}

main();
