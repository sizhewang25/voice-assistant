import { spawn } from 'node:child_process';

import { BrainError } from '../errors.mjs';

export const SSH_BINARY = '/usr/bin/ssh';
export const REMOTE_CODEX_BINARY = '/opt/homebrew/bin/codex';
export const REMOTE_ENV_PATH = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin';
export const REMOTE_PID_MARKER = 'VOICE_ASSISTANT_CODEX_LAUNCHER_PID=';

export const FIXED_SSH_ARGS = Object.freeze([
  '-T',
  '-oBatchMode=yes',
  '-oStrictHostKeyChecking=yes',
  '-oConnectTimeout=8',
  '-oServerAliveInterval=15',
  '-oServerAliveCountMax=3',
]);

export const DEFAULT_CLOSE_TIMEOUT_MS = 3000;
export const DEFAULT_CLOSE_KILL_GRACE_MS = 1000;

const MAX_TARGET_CHARS = 255;
const MAX_CWD_CHARS = 1024;
const MAX_STDERR_LINE_BYTES = 512;
const MAX_PID_VALUE = 2_147_483_647;
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const SSH_TARGET_PATTERN = /^(?:[A-Za-z0-9_][A-Za-z0-9._-]{0,63}@)?(?:\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9][A-Za-z0-9._-]{0,252})$/;
const PID_MARKER_LINE_PATTERN = /^VOICE_ASSISTANT_CODEX_LAUNCHER_PID=([1-9][0-9]{0,9})\r?$/;

function assertPositiveInt(value, label, max = 60 * 1000) {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > max
  ) {
    throw new BrainError(
      'invalid_config',
      `${label} must be an integer between 1 and ${max}.`,
      500,
      false,
    );
  }
  return value;
}

/**
 * Validates operator-supplied CODEX_SSH_TARGET without exposing the raw value
 * in error messages.
 */
export function validateSshTarget(rawTarget) {
  if (typeof rawTarget !== 'string') {
    throw new BrainError(
      'invalid_config',
      'CODEX_SSH_TARGET must be a non-empty SSH target.',
      500,
      false,
    );
  }
  if (
    rawTarget.length === 0 ||
    rawTarget.length > MAX_TARGET_CHARS ||
    CONTROL_CHAR_PATTERN.test(rawTarget) ||
    rawTarget !== rawTarget.trim() ||
    rawTarget.startsWith('-') ||
    !SSH_TARGET_PATTERN.test(rawTarget)
  ) {
    throw new BrainError(
      'invalid_config',
      'CODEX_SSH_TARGET format is invalid.',
      500,
      false,
    );
  }
  return rawTarget;
}

/**
 * Validates operator-supplied CODEX_REMOTE_CWD as an absolute POSIX path
 * without control characters.
 */
export function validateRemoteCwd(rawCwd) {
  if (typeof rawCwd !== 'string') {
    throw new BrainError(
      'invalid_config',
      'CODEX_REMOTE_CWD must be a non-empty absolute path.',
      500,
      false,
    );
  }
  if (
    rawCwd.length === 0 ||
    rawCwd.length > MAX_CWD_CHARS ||
    !rawCwd.startsWith('/') ||
    CONTROL_CHAR_PATTERN.test(rawCwd)
  ) {
    throw new BrainError(
      'invalid_config',
      'CODEX_REMOTE_CWD must be an absolute POSIX path without control characters.',
      500,
      false,
    );
  }
  return rawCwd;
}

/**
 * POSIX single-quote escaping for operator-supplied remote path arguments.
 */
export function shellQuotePosix(value) {
  if (typeof value !== 'string' || value.includes('\0')) {
    throw new BrainError(
      'invalid_config',
      'Cannot shell-quote invalid value.',
      500,
      false,
    );
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Builds the fixed remote Codex stdio launcher command.
 * Writes only the owned remote launcher PID marker to stderr (never stdout/JSONL).
 */
export function buildRemoteCodexCommand(remoteCwd) {
  const validCwd = validateRemoteCwd(remoteCwd);
  const quotedCwd = shellQuotePosix(validCwd);
  return (
    `cd ${quotedCwd} && ` +
    `printf '${REMOTE_PID_MARKER}%s\\n' "$$" >&2 && ` +
    `exec env PATH=${REMOTE_ENV_PATH} ${REMOTE_CODEX_BINARY} app-server --listen stdio://`
  );
}

/**
 * Builds the exact fixed SSH argv list (no -n, no PTY, no daemon channel reuse).
 */
export function buildSshArgs({ target, remoteCwd }) {
  const validTarget = validateSshTarget(target);
  const remoteCommand = buildRemoteCodexCommand(remoteCwd);
  return Object.freeze([
    ...FIXED_SSH_ARGS,
    '--',
    validTarget,
    remoteCommand,
  ]);
}

function parsePidMarkerLine(line) {
  const match = PID_MARKER_LINE_PATTERN.exec(line);
  if (!match) {
    return null;
  }
  const pid = Number.parseInt(match[1], 10);
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > MAX_PID_VALUE) {
    return null;
  }
  return pid;
}

/**
 * Creates a thin application-owned SSH child transport exposing stdio and
 * EventEmitter semantics compatible with createCodexStdioBridge().
 *
 * - Exposes localPid and remoteLauncherPid (parsed only from REMOTE_PID_MARKER
 *   on stderr) so operators can perform exact owned-PID verification.
 * - Discards all other stderr bytes; never logs raw stderr or mixes it into JSONL.
 * - close() closes stdin, waits bounded closeTimeoutMs for the SSH child to exit,
 *   and sends SIGTERM to THAT owned SSH child only on deadline.
 * - Never claims SSH close proves remote exit (remoteExitProven is always false).
 */
export function createCodexSshTransport({
  target,
  remoteCwd,
  spawnImpl = spawn,
  closeTimeoutMs = DEFAULT_CLOSE_TIMEOUT_MS,
  closeKillGraceMs = DEFAULT_CLOSE_KILL_GRACE_MS,
  onPid = () => {},
} = {}) {
  if (typeof spawnImpl !== 'function') {
    throw new TypeError('spawnImpl must be a function.');
  }
  if (typeof onPid !== 'function') {
    throw new TypeError('onPid must be a function.');
  }

  const validTarget = validateSshTarget(target);
  const validCwd = validateRemoteCwd(remoteCwd);
  const effectiveCloseTimeoutMs = assertPositiveInt(closeTimeoutMs, 'closeTimeoutMs');
  const effectiveKillGraceMs = assertPositiveInt(closeKillGraceMs, 'closeKillGraceMs');
  const args = buildSshArgs({ target: validTarget, remoteCwd: validCwd });

  const child = spawnImpl(SSH_BINARY, [...args], {
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: false,
    windowsHide: true,
  });

  if (
    !child ||
    typeof child.on !== 'function' ||
    typeof child.removeListener !== 'function' ||
    !child.stdin ||
    !child.stdout
  ) {
    throw new BrainError(
      'provider_unavailable',
      'Failed to launch SSH child transport.',
      502,
      false,
    );
  }

  const localPid = typeof child.pid === 'number' && Number.isSafeInteger(child.pid) && child.pid > 0
    ? child.pid
    : null;
  let remoteLauncherPid = null;
  let exited = false;
  let exitCode = null;
  let exitSignal = null;
  let closePromise = null;
  let stderrLine = '';
  let stderrDiscardLine = false;
  let stderrDetached = false;

  const exitWaiters = new Set();

  const notifyPid = () => {
    try {
      onPid(Object.freeze({
        localPid,
        remoteLauncherPid,
        remoteExitProven: false,
      }));
    } catch {
      // PID observers must never alter transport lifecycle.
    }
  };

  if (localPid !== null) {
    notifyPid();
  }

  const onStdinError = () => {
    // Broken pipe during teardown is expected; lifecycle settles via exit/close.
  };

  if (typeof child.stdin.on === 'function') {
    child.stdin.on('error', onStdinError);
  }

  const consumeStderrLine = (line) => {
    if (remoteLauncherPid !== null || line.length === 0) {
      return;
    }
    const parsedPid = parsePidMarkerLine(line);
    if (parsedPid !== null) {
      remoteLauncherPid = parsedPid;
      notifyPid();
    }
  };

  const onStderrData = (chunk) => {
    if (remoteLauncherPid !== null) {
      // Marker already captured; discard all remaining stderr bytes.
      stderrLine = '';
      stderrDiscardLine = false;
      return;
    }
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    let offset = 0;
    while (offset < buf.byteLength) {
      const nlIndex = buf.indexOf(0x0a, offset);
      const end = nlIndex === -1 ? buf.byteLength : nlIndex;
      const segment = buf.subarray(offset, end);

      if (!stderrDiscardLine) {
        if (stderrLine.length + segment.byteLength > MAX_STDERR_LINE_BYTES) {
          stderrLine = '';
          stderrDiscardLine = true;
        } else {
          stderrLine += segment.toString('utf8');
        }
      }

      if (nlIndex !== -1) {
        if (!stderrDiscardLine) {
          consumeStderrLine(stderrLine);
        }
        stderrLine = '';
        stderrDiscardLine = false;
        offset = nlIndex + 1;
      } else {
        break;
      }
    }
  };

  const onStderrError = () => {
    // Discard stderr stream errors without exposing arbitrary stderr content.
    stderrLine = '';
    stderrDiscardLine = false;
  };

  const detachStderr = () => {
    if (stderrDetached) {
      return;
    }
    stderrDetached = true;
    stderrLine = '';
    stderrDiscardLine = false;
    if (child.stderr && typeof child.stderr.removeListener === 'function') {
      child.stderr.removeListener('data', onStderrData);
      child.stderr.removeListener('error', onStderrError);
    }
  };

  if (child.stderr && typeof child.stderr.on === 'function') {
    child.stderr.on('data', onStderrData);
    child.stderr.on('error', onStderrError);
  }

  const resolveExitWaiters = () => {
    const waiters = Array.from(exitWaiters);
    exitWaiters.clear();
    for (const resolve of waiters) {
      resolve();
    }
  };

  const markExited = (code, signal) => {
    if (exited) {
      return;
    }
    exited = true;
    exitCode = typeof code === 'number' ? code : null;
    exitSignal = typeof signal === 'string' ? signal : null;
    resolveExitWaiters();
  };

  const onChildExit = (code, signal) => {
    markExited(code, signal);
  };

  const onChildClose = (code, signal) => {
    if (stderrLine.length > 0 && !stderrDiscardLine) {
      consumeStderrLine(stderrLine);
    }
    detachStderr();
    markExited(code, signal);
  };

  const onChildError = () => {
    // Waiters should not hang if spawn emits error without exit.
    markExited(null, null);
  };

  child.on('exit', onChildExit);
  child.on('close', onChildClose);
  child.on('error', onChildError);

  const waitForExit = (timeoutMs) => {
    if (exited) {
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      let settled = false;
      const done = (didExit) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        exitWaiters.delete(onExit);
        resolve(didExit);
      };
      const onExit = () => done(true);
      // Keep the close deadline timer referenced so awaiting close() stays bounded
      // until the child exits or SIGTERM fires, even without other active handles.
      const timer = setTimeout(() => done(false), timeoutMs);
      exitWaiters.add(onExit);
    });
  };

  const close = () => {
    if (closePromise) {
      return closePromise;
    }
    closePromise = (async () => {
      let signalSent = false;
      let timedOut = false;

      if (!exited && child.stdin && !child.stdin.destroyed && !child.stdin.writableEnded) {
        try {
          if (typeof child.stdin.end === 'function') {
            child.stdin.end();
          }
        } catch {
          // Ignore close error on already-closing pipe.
        }
      }

      const exitedGracefully = await waitForExit(effectiveCloseTimeoutMs);
      if (!exitedGracefully && !exited) {
        timedOut = true;
        if (typeof child.kill === 'function') {
          try {
            child.kill('SIGTERM');
            signalSent = true;
          } catch {
            // Child may have exited concurrently.
          }
        }
        await waitForExit(effectiveKillGraceMs);
      }

      detachStderr();
      if (typeof child.stdin?.removeListener === 'function') {
        child.stdin.removeListener('error', onStdinError);
      }
      child.removeListener('exit', onChildExit);
      child.removeListener('close', onChildClose);
      child.removeListener('error', onChildError);

      return Object.freeze({
        localPid,
        remoteLauncherPid,
        exited,
        exitCode,
        exitSignal,
        signalSent,
        timedOut,
        remoteExitProven: false,
      });
    })();
    return closePromise;
  };

  return Object.freeze({
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr ?? null,
    get localPid() {
      return localPid;
    },
    get remoteLauncherPid() {
      return remoteLauncherPid;
    },
    get exited() {
      return exited;
    },
    get closed() {
      return exited || closePromise !== null;
    },
    get remoteExitProven() {
      return false;
    },
    getPids() {
      return Object.freeze({
        localPid,
        remoteLauncherPid,
        remoteExitProven: false,
      });
    },
    on(eventName, listener) {
      child.on(eventName, listener);
      return this;
    },
    once(eventName, listener) {
      if (typeof child.once === 'function') {
        child.once(eventName, listener);
      } else {
        child.on(eventName, listener);
      }
      return this;
    },
    removeListener(eventName, listener) {
      child.removeListener(eventName, listener);
      return this;
    },
    close,
  });
}
