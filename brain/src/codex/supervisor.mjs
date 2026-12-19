import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  BrainError,
  createCodexRuntimeUnverifiedError,
} from '../errors.mjs';

const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const SHA256_HEX_PATTERN = /^[A-Fa-f0-9]{64}$/;
const VERSION_LINE_PATTERN = /^(?:codex(?:-cli)? )?(0\.178\.0(?:-alpha\.5)?)$/;

export const ACCEPTED_CODEX_VERSIONS = Object.freeze([
  '0.178.0',
  '0.178.0-alpha.5',
]);

const ACCEPTED_CODEX_VERSION_SET = new Set(ACCEPTED_CODEX_VERSIONS);

export const CODEX_VERSION_ARGS = Object.freeze(['--version']);
export const CODEX_APP_SERVER_ARGS = Object.freeze([
  'app-server',
  '--listen',
  'stdio://',
]);

export const DEFAULT_SUPERVISOR_LIMITS = Object.freeze({
  versionTimeoutMs: 5 * 1000,
  maxVersionOutputBytes: 4 * 1024,
  startupTimeoutMs: 10 * 1000,
  stopTimeoutMs: 2 * 1000,
  killTimeoutMs: 2 * 1000,
  maxBinaryBytes: 512 * 1024 * 1024,
});

export const RUNTIME_UNVERIFIED_BLOCKERS = Object.freeze([
  'readOnly_allows_user_file_reads',
  'inherited_global_mcp_apps_plugins_hooks_not_disabled',
  'no_tools_claim_unproven_in_app_server_schema',
]);

export const DEFAULT_RUNTIME_POLICY_VERIFIER = Object.freeze({
  isDefault: true,
  verify() {
    return Object.freeze({
      verified: false,
      code: 'codex_runtime_unverified',
      reason: 'runtime_policy_unverified',
      blockers: RUNTIME_UNVERIFIED_BLOCKERS,
      message: 'Codex app-server runtime isolation is not verified; refusing to launch.',
      expectedRealPath: null,
      expectedSha256: null,
      expectedVersion: null,
      noToolsProven: false,
    });
  },
});

export function createDefaultRuntimePolicyVerifier() {
  return DEFAULT_RUNTIME_POLICY_VERIFIER;
}

export function isDefaultPolicyVerifier(verifier) {
  return (
    verifier === DEFAULT_RUNTIME_POLICY_VERIFIER ||
    verifier?.isDefault === true
  );
}

function assertPositiveInt(value, label, max = 10 * 60 * 1000) {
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

export function validateCodexBinaryPath(rawPath) {
  if (typeof rawPath !== 'string') {
    throw new BrainError(
      'invalid_config',
      'Codex binary path must be a non-empty absolute path.',
      500,
      false,
    );
  }
  if (rawPath.length === 0 || rawPath.trim().length === 0) {
    throw new BrainError(
      'invalid_config',
      'Codex binary path must be a non-empty absolute path.',
      500,
      false,
    );
  }
  if (CONTROL_CHAR_PATTERN.test(rawPath)) {
    throw new BrainError(
      'invalid_config',
      'Codex binary path must not contain control characters.',
      500,
      false,
    );
  }
  if (rawPath.trim() !== rawPath) {
    throw new BrainError(
      'invalid_config',
      'Codex binary path must not have leading or trailing whitespace.',
      500,
      false,
    );
  }
  if (!path.isAbsolute(rawPath)) {
    throw new BrainError(
      'invalid_config',
      'Codex binary path must be an absolute path; PATH discovery is disabled.',
      500,
      false,
    );
  }
  return rawPath;
}

export function validateCodexBinarySha256(rawPin) {
  if (rawPin === undefined || rawPin === null) {
    return null;
  }
  if (typeof rawPin !== 'string') {
    throw new BrainError(
      'invalid_config',
      'Codex binary SHA-256 pin must be a 64-character hex string.',
      500,
      false,
    );
  }
  const trimmed = rawPin.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (!SHA256_HEX_PATTERN.test(trimmed)) {
    throw new BrainError(
      'invalid_config',
      'Codex binary SHA-256 pin must be a 64-character hex string.',
      500,
      false,
    );
  }
  return trimmed.toLowerCase();
}

export function parseCodexVersionOutput(rawStdout) {
  if (typeof rawStdout !== 'string') {
    throw createCodexRuntimeUnverifiedError(
      'Codex version output could not be read.',
      'version_unsupported',
    );
  }
  let normalized = rawStdout;
  if (normalized.endsWith('\r\n')) {
    normalized = normalized.slice(0, -2);
  } else if (normalized.endsWith('\n')) {
    normalized = normalized.slice(0, -1);
  }
  const match = VERSION_LINE_PATTERN.exec(normalized);
  if (!match || !ACCEPTED_CODEX_VERSION_SET.has(match[1])) {
    throw createCodexRuntimeUnverifiedError(
      'Configured Codex binary version is not in the accepted allowlist.',
      'version_unsupported',
    );
  }
  return match[1];
}

async function resolveExecutableBinary(binaryPath) {
  let realPath;
  let stats;
  try {
    realPath = await fs.promises.realpath(binaryPath);
    stats = await fs.promises.stat(realPath);
  } catch {
    throw new BrainError(
      'provider_unavailable',
      'Configured Codex binary could not be accessed.',
      503,
      false,
    );
  }
  if (!stats.isFile()) {
    throw new BrainError(
      'invalid_config',
      'Configured Codex binary path must point to a regular file.',
      500,
      false,
    );
  }
  try {
    await fs.promises.access(realPath, fs.constants.X_OK);
  } catch {
    throw new BrainError(
      'provider_unavailable',
      'Configured Codex binary is not executable.',
      503,
      false,
    );
  }
  return realPath;
}

function computeFileSha256(realPath, maxBytes) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    let totalBytes = 0;
    let settled = false;
    const stream = fs.createReadStream(realPath);

    const fail = (err) => {
      if (settled) {
        return;
      }
      settled = true;
      stream.destroy();
      reject(err);
    };

    stream.on('data', (chunk) => {
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        fail(
          new BrainError(
            'invalid_config',
            'Configured Codex binary exceeds the maximum allowed size.',
            500,
            false,
          ),
        );
        return;
      }
      hash.update(chunk);
    });

    stream.on('error', () => {
      fail(
        new BrainError(
          'provider_unavailable',
          'Configured Codex binary could not be read for integrity verification.',
          503,
          false,
        ),
      );
    });

    stream.on('end', () => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(hash.digest('hex'));
    });
  });
}

function sha256Matches(actualHex, expectedHex) {
  const actualBuf = Buffer.from(actualHex, 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (actualBuf.byteLength !== expectedBuf.byteLength) {
    return false;
  }
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function isExactAppServerArgs(args) {
  return (
    Array.isArray(args) &&
    args.length === CODEX_APP_SERVER_ARGS.length &&
    args.every((item, idx) => item === CODEX_APP_SERVER_ARGS[idx])
  );
}

const activeTerminations = new WeakMap();

function terminateChildBounded(child, { stopTimeoutMs, killTimeoutMs }) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({
      exited: true,
      signal_used: null,
      exit_code: child ? child.exitCode : null,
      exit_signal: child ? child.signalCode : null,
    });
  }

  const existing = activeTerminations.get(child);
  if (existing) {
    return existing;
  }

  const promise = new Promise((resolve) => {
    let settled = false;
    let signalUsed = null;
    let stopTimer = null;
    let killTimer = null;

    const cleanup = () => {
      if (stopTimer !== null) {
        clearTimeout(stopTimer);
        stopTimer = null;
      }
      if (killTimer !== null) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      child.removeListener('exit', onExit);
      child.removeListener('error', onError);
    };

    const finish = (exited, exitCode = null, exitSignal = null) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve({
        exited,
        signal_used: signalUsed,
        exit_code: exitCode,
        exit_signal: exitSignal,
      });
    };

    const onExit = (code, sig) => {
      finish(true, code, sig);
    };

    const onError = () => {
      finish(child.exitCode !== null || child.signalCode !== null, child.exitCode, child.signalCode);
    };

    child.once('exit', onExit);
    child.once('error', onError);

    try {
      signalUsed = 'SIGTERM';
      child.kill('SIGTERM');
    } catch {
      finish(child.exitCode !== null || child.signalCode !== null, child.exitCode, child.signalCode);
      return;
    }

    stopTimer = setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) {
        finish(true, child.exitCode, child.signalCode);
        return;
      }
      try {
        signalUsed = 'SIGKILL';
        child.kill('SIGKILL');
      } catch {
        finish(child.exitCode !== null || child.signalCode !== null, child.exitCode, child.signalCode);
        return;
      }
      killTimer = setTimeout(() => {
        finish(child.exitCode !== null || child.signalCode !== null, child.exitCode, child.signalCode);
      }, killTimeoutMs);
      if (typeof killTimer.unref === 'function') {
        killTimer.unref();
      }
    }, stopTimeoutMs);
    if (typeof stopTimer.unref === 'function') {
      stopTimer.unref();
    }
  }).finally(() => {
    activeTerminations.delete(child);
  });

  activeTerminations.set(child, promise);
  return promise;
}

/**
 * Owned stdio supervisor for a single Codex app-server child process.
 *
 * Security invariants:
 * - Only accepts an explicit absolute binary path (no PATH discovery, no shell, no caller argv).
 * - Never reads/copies OAuth tokens or global config, and never overrides HOME/CODEX_HOME.
 * - Fails visibly closed with codex_runtime_unverified before spawning app-server
 *   unless an injected operator policyVerifier supplies an explicit verified verdict
 *   matching the exact resolved realPath, SHA-256, and accepted --version output.
 * - Creates a fresh app-owned empty mkdtemp directory and deletes only directories it created.
 * - Single-use lifecycle: never auto-restarts or attaches to existing daemons/sockets.
 * - Terminates only its own child via SIGTERM then SIGKILL within bounded deadlines.
 */
export function createCodexSupervisor({
  binaryPath,
  binarySha256 = null,
  policyVerifier = createDefaultRuntimePolicyVerifier(),
  limits = {},
  spawnImpl = spawn,
} = {}) {
  const validatedBinaryPath = validateCodexBinaryPath(binaryPath);
  const pinnedSha256 = validateCodexBinarySha256(binarySha256);

  if (!policyVerifier || typeof policyVerifier.verify !== 'function') {
    throw new BrainError(
      'invalid_config',
      'Codex policyVerifier must provide a verify() function.',
      500,
      false,
    );
  }
  if (typeof spawnImpl !== 'function') {
    throw new TypeError('spawnImpl must be a function.');
  }

  const effectiveLimits = Object.freeze({
    versionTimeoutMs: assertPositiveInt(
      limits.versionTimeoutMs ?? DEFAULT_SUPERVISOR_LIMITS.versionTimeoutMs,
      'limits.versionTimeoutMs',
    ),
    maxVersionOutputBytes: assertPositiveInt(
      limits.maxVersionOutputBytes ?? DEFAULT_SUPERVISOR_LIMITS.maxVersionOutputBytes,
      'limits.maxVersionOutputBytes',
      64 * 1024,
    ),
    startupTimeoutMs: assertPositiveInt(
      limits.startupTimeoutMs ?? DEFAULT_SUPERVISOR_LIMITS.startupTimeoutMs,
      'limits.startupTimeoutMs',
    ),
    stopTimeoutMs: assertPositiveInt(
      limits.stopTimeoutMs ?? DEFAULT_SUPERVISOR_LIMITS.stopTimeoutMs,
      'limits.stopTimeoutMs',
    ),
    killTimeoutMs: assertPositiveInt(
      limits.killTimeoutMs ?? DEFAULT_SUPERVISOR_LIMITS.killTimeoutMs,
      'limits.killTimeoutMs',
    ),
    maxBinaryBytes: assertPositiveInt(
      limits.maxBinaryBytes ?? DEFAULT_SUPERVISOR_LIMITS.maxBinaryBytes,
      'limits.maxBinaryBytes',
      2 * 1024 * 1024 * 1024,
    ),
  });

  let state = 'idle'; // 'idle' | 'starting' | 'running' | 'stopping' | 'closed'
  let activeChild = null;
  let versionChild = null;
  let ownedCwd = null;
  let stderrBytes = 0;
  let startPromise = null;
  let closePromise = null;
  let lastVersionInfo = null;
  let lastExitInfo = null;
  const ownedDirs = new Set();
  const pendingCleanups = new Set();

  const cleanupOwnedDir = (dirPath) => {
    if (!dirPath || !ownedDirs.has(dirPath)) {
      return Promise.resolve(false);
    }
    const promise = (async () => {
      try {
        await fs.promises.rm(dirPath, { recursive: true, force: true });
        ownedDirs.delete(dirPath);
        if (ownedCwd === dirPath) {
          ownedCwd = null;
        }
        return true;
      } catch {
        return false;
      } finally {
        pendingCleanups.delete(promise);
      }
    })();
    pendingCleanups.add(promise);
    return promise;
  };

  const runVersionProbeInternal = async (realPath, actualSha256) => {
    if (state === 'stopping' || state === 'closed') {
      const closedErr = new BrainError(
        'provider_unavailable',
        'Codex supervisor is closed.',
        502,
        false,
      );
      closedErr.reason = 'supervisor_closed';
      throw closedErr;
    }

    const stdoutChunks = [];
    let stdoutBytes = 0;
    let stderrCount = 0;

    return new Promise((resolve, reject) => {
      let settled = false;
      let aborting = false;
      let timer = null;
      let child;

      const finish = (err, result) => {
        if (settled) {
          return;
        }
        settled = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (versionChild === child) {
          versionChild = null;
        }
        if (err) {
          reject(err);
        } else {
          resolve(result);
        }
      };

      const abortAndFail = async (err) => {
        if (settled || aborting) {
          return;
        }
        aborting = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (child) {
          if (child.stdout && !child.stdout.destroyed) {
            child.stdout.destroy();
          }
          if (child.stderr && !child.stderr.destroyed) {
            child.stderr.destroy();
          }
          await terminateChildBounded(child, {
            stopTimeoutMs: effectiveLimits.stopTimeoutMs,
            killTimeoutMs: effectiveLimits.killTimeoutMs,
          });
        }
        finish(err);
      };

      try {
        // Explicit --version command only; shell: false; no HOME/CODEX_HOME overrides.
        child = spawnImpl(realPath, [...CODEX_VERSION_ARGS], {
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch {
        finish(
          new BrainError(
            'provider_unavailable',
            'Failed to run Codex version probe.',
            503,
            false,
          ),
        );
        return;
      }

      versionChild = child;
      if (state === 'stopping' || state === 'closed') {
        if (child.stdout) {
          child.stdout.on('error', () => {});
        }
        if (child.stderr) {
          child.stderr.on('error', () => {});
        }
        const closedErr = new BrainError(
          'provider_unavailable',
          'Codex supervisor closed during version probe.',
          502,
          false,
        );
        closedErr.reason = 'supervisor_closed';
        void abortAndFail(closedErr);
        return;
      }

      timer = setTimeout(() => {
        if (settled || aborting) {
          return;
        }
        const timeoutErr = new BrainError(
          'provider_unavailable',
          'Codex version probe timed out.',
          504,
          false,
        );
        timeoutErr.reason = 'version_probe_timeout';
        void abortAndFail(timeoutErr);
      }, effectiveLimits.versionTimeoutMs);
      if (typeof timer.unref === 'function') {
        timer.unref();
      }

      child.stdout.on('data', (chunk) => {
        if (settled || aborting) {
          return;
        }
        stdoutBytes += chunk.byteLength;
        if (stdoutBytes > effectiveLimits.maxVersionOutputBytes) {
          const err = new BrainError(
            'provider_unavailable',
            'Codex version probe output exceeded byte limit.',
            502,
            false,
          );
          err.reason = 'version_probe_oversize';
          void abortAndFail(err);
          return;
        }
        stdoutChunks.push(chunk);
      });

      child.stderr.on('data', (chunk) => {
        if (settled || aborting) {
          return;
        }
        stderrCount += chunk.byteLength;
        if (stderrCount > effectiveLimits.maxVersionOutputBytes) {
          const err = new BrainError(
            'provider_unavailable',
            'Codex version probe stderr exceeded byte limit.',
            502,
            false,
          );
          err.reason = 'version_probe_oversize';
          void abortAndFail(err);
        }
      });

      child.once('error', () => {
        if (settled || aborting) {
          return;
        }
        if (state === 'stopping' || state === 'closed') {
          const err = new BrainError(
            'provider_unavailable',
            'Codex supervisor closed during version probe.',
            502,
            false,
          );
          err.reason = 'supervisor_closed';
          finish(err);
          return;
        }
        const err = new BrainError(
          'provider_unavailable',
          'Codex version probe failed to execute.',
          503,
          false,
        );
        err.reason = 'version_probe_error';
        finish(err);
      });

      child.once('close', (code, signal) => {
        if (settled || aborting) {
          return;
        }
        if (state === 'stopping' || state === 'closed') {
          const err = new BrainError(
            'provider_unavailable',
            'Codex supervisor closed during version probe.',
            502,
            false,
          );
          err.reason = 'supervisor_closed';
          finish(err);
          return;
        }
        if (signal !== null || code !== 0) {
          const err = new BrainError(
            'provider_unavailable',
            'Codex version probe exited unsuccessfully.',
            502,
            false,
          );
          err.reason = 'version_probe_exit';
          finish(err);
          return;
        }
        const rawStdout = Buffer.concat(stdoutChunks).toString('utf8');
        let matchedVersion;
        try {
          matchedVersion = parseCodexVersionOutput(rawStdout);
        } catch (err) {
          finish(err);
          return;
        }
        const info = Object.freeze({
          version: matchedVersion,
          accepted: true,
          compatibility_proven: false,
          sha256: actualSha256,
          sha256_pinned: pinnedSha256 !== null,
        });
        lastVersionInfo = info;
        finish(null, info);
      });
    });
  };

  const verifyBinaryIdentity = async () => {
    const realPath = await resolveExecutableBinary(validatedBinaryPath);
    const actualSha256 = await computeFileSha256(
      realPath,
      effectiveLimits.maxBinaryBytes,
    );
    if (pinnedSha256 !== null && !sha256Matches(actualSha256, pinnedSha256)) {
      throw createCodexRuntimeUnverifiedError(
        'Configured Codex binary failed SHA-256 verification.',
        'binary_sha256_mismatch',
      );
    }
    return { realPath, actualSha256 };
  };

  const verifyPolicyForChild = async ({ realPath, actualSha256, version }) => {
    let verdict;
    try {
      verdict = await policyVerifier.verify(
        Object.freeze({
          binaryRealPath: realPath,
          binarySha256: actualSha256,
          version,
          args: CODEX_APP_SERVER_ARGS,
          noToolsProven: false,
        }),
      );
    } catch {
      throw createCodexRuntimeUnverifiedError(
        'Codex runtime policy verifier failed; refusing to launch.',
        'runtime_policy_error',
      );
    }

    if (!verdict || typeof verdict !== 'object' || verdict.verified !== true) {
      const reason = typeof verdict?.reason === 'string'
        ? verdict.reason
        : 'runtime_policy_unverified';
      const msg = typeof verdict?.message === 'string' && verdict.message.trim().length > 0
        ? verdict.message
        : 'Codex app-server runtime isolation is not verified; refusing to launch.';
      throw createCodexRuntimeUnverifiedError(msg, reason);
    }

    if (
      verdict.expectedRealPath !== realPath ||
      verdict.expectedSha256 !== actualSha256 ||
      verdict.expectedVersion !== version
    ) {
      throw createCodexRuntimeUnverifiedError(
        'Codex runtime verifier verdict did not match the exact target binary identity.',
        'verifier_identity_mismatch',
      );
    }

    if (
      verdict.expectedArgs !== undefined &&
      !isExactAppServerArgs(verdict.expectedArgs)
    ) {
      throw createCodexRuntimeUnverifiedError(
        'Codex runtime verifier verdict did not match the fixed app-server arguments.',
        'verifier_identity_mismatch',
      );
    }
  };

  const closeInternal = async () => {
    if (state === 'closed') {
      if (pendingCleanups.size > 0) {
        await Promise.allSettled(Array.from(pendingCleanups));
      }
      const remainingDirs = Array.from(ownedDirs);
      let allRemoved = true;
      for (const dir of remainingDirs) {
        const removed = await cleanupOwnedDir(dir);
        if (!removed) {
          allRemoved = false;
        }
      }
      return Object.freeze({
        closed: true,
        signal_used: lastExitInfo?.signal_used ?? null,
        exited: true,
        cwd_removed: allRemoved && ownedDirs.size === 0,
      });
    }
    state = 'stopping';

    const vChild = versionChild;
    if (vChild) {
      if (vChild.stdout && !vChild.stdout.destroyed) {
        vChild.stdout.destroy();
      }
      if (vChild.stderr && !vChild.stderr.destroyed) {
        vChild.stderr.destroy();
      }
      await terminateChildBounded(vChild, {
        stopTimeoutMs: effectiveLimits.stopTimeoutMs,
        killTimeoutMs: effectiveLimits.killTimeoutMs,
      });
      if (versionChild === vChild) {
        versionChild = null;
      }
    }

    const child = activeChild;
    let termResult = { exited: true, signal_used: null };
    if (child) {
      if (child.stdin && !child.stdin.destroyed && !child.stdin.writableEnded) {
        try {
          child.stdin.end();
        } catch {
          // Ignore close errors while shutting down.
        }
      }
      termResult = await terminateChildBounded(child, {
        stopTimeoutMs: effectiveLimits.stopTimeoutMs,
        killTimeoutMs: effectiveLimits.killTimeoutMs,
      });
      if (child.stdout && !child.stdout.destroyed) {
        child.stdout.destroy();
      }
      if (child.stderr && !child.stderr.destroyed) {
        child.stderr.destroy();
      }
      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.destroy();
      }
      if (activeChild === child) {
        activeChild = null;
      }
    }

    lastExitInfo = termResult;
    if (pendingCleanups.size > 0) {
      await Promise.allSettled(Array.from(pendingCleanups));
    }
    const dirs = Array.from(ownedDirs);
    let allRemoved = true;
    for (const dir of dirs) {
      const removed = await cleanupOwnedDir(dir);
      if (!removed) {
        allRemoved = false;
      }
    }

    state = 'closed';
    return Object.freeze({
      closed: true,
      signal_used: termResult.signal_used,
      exited: termResult.exited,
      cwd_removed: allRemoved && ownedDirs.size === 0,
    });
  };

  const close = () => {
    if (closePromise) {
      return closePromise.then(async (result) => {
        if (pendingCleanups.size > 0) {
          await Promise.allSettled(Array.from(pendingCleanups));
        }
        if (ownedDirs.size > 0) {
          for (const dir of Array.from(ownedDirs)) {
            await cleanupOwnedDir(dir);
          }
        }
        return Object.freeze({
          ...result,
          cwd_removed: ownedDirs.size === 0,
        });
      });
    }
    closePromise = closeInternal();
    return closePromise;
  };

  const probeVersion = async () => {
    if (state === 'closed' || state === 'stopping') {
      throw new BrainError(
        'provider_unavailable',
        'Codex supervisor is closed.',
        502,
        false,
      );
    }
    const { realPath, actualSha256 } = await verifyBinaryIdentity();
    return runVersionProbeInternal(realPath, actualSha256);
  };

  const start = async () => {
    if (state === 'closed' || state === 'stopping') {
      throw new BrainError(
        'provider_unavailable',
        'Codex supervisor is closed and will not auto-restart.',
        502,
        false,
      );
    }
    if (state === 'running' && activeChild) {
      return Object.freeze({
        child: activeChild,
        cwd: ownedCwd,
        version: lastVersionInfo,
      });
    }
    if (startPromise) {
      return startPromise;
    }

    state = 'starting';
    startPromise = (async () => {
      // Fail visibly closed BEFORE touching binary, creating cwd, or spawning app-server
      // when using the built-in default unverified verifier.
      if (isDefaultPolicyVerifier(policyVerifier)) {
        state = 'closed';
        const verdict = policyVerifier.verify();
        throw createCodexRuntimeUnverifiedError(
          verdict?.message,
          verdict?.reason ?? 'runtime_policy_unverified',
        );
      }

      try {
        const { realPath, actualSha256 } = await verifyBinaryIdentity();
        const versionInfo = await runVersionProbeInternal(realPath, actualSha256);

        if (state !== 'starting') {
          throw new BrainError(
            'provider_unavailable',
            'Codex supervisor closed during startup.',
            502,
            false,
          );
        }

        await verifyPolicyForChild({
          realPath,
          actualSha256,
          version: versionInfo.version,
        });

        if (state !== 'starting') {
          throw new BrainError(
            'provider_unavailable',
            'Codex supervisor closed during startup.',
            502,
            false,
          );
        }

        const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'va-codex-'));
        ownedDirs.add(dir);
        if (state !== 'starting') {
          await cleanupOwnedDir(dir);
          throw new BrainError(
            'provider_unavailable',
            'Codex supervisor closed during startup.',
            502,
            false,
          );
        }
        ownedCwd = dir;
        try {
          await fs.promises.chmod(dir, 0o700);
        } catch {
          // Best-effort tightening on platforms where mkdtemp is already 0700.
        }

        if (state !== 'starting') {
          await cleanupOwnedDir(dir);
          throw new BrainError(
            'provider_unavailable',
            'Codex supervisor closed during startup.',
            502,
            false,
          );
        }

        let child;
        try {
          // Fixed argv only, shell: false, fresh empty app-owned cwd, own pipes,
          // no HOME/CODEX_HOME overrides.
          child = spawnImpl(realPath, [...CODEX_APP_SERVER_ARGS], {
            cwd: dir,
            shell: false,
            stdio: ['pipe', 'pipe', 'pipe'],
          });
        } catch {
          await cleanupOwnedDir(dir);
          state = 'closed';
          throw new BrainError(
            'provider_unavailable',
            'Failed to spawn Codex app-server child.',
            502,
            false,
          );
        }

        activeChild = child;
        if (state !== 'starting') {
          child.on('error', () => {});
          if (child.stdin) {
            child.stdin.on('error', () => {});
          }
          if (child.stdout) {
            child.stdout.on('error', () => {});
          }
          if (child.stderr) {
            child.stderr.on('error', () => {});
          }
          if (child.stdout && !child.stdout.destroyed) {
            child.stdout.destroy();
          }
          if (child.stderr && !child.stderr.destroyed) {
            child.stderr.destroy();
          }
          if (child.stdin && !child.stdin.destroyed) {
            child.stdin.destroy();
          }
          await terminateChildBounded(child, {
            stopTimeoutMs: effectiveLimits.stopTimeoutMs,
            killTimeoutMs: effectiveLimits.killTimeoutMs,
          });
          if (activeChild === child) {
            activeChild = null;
          }
          await cleanupOwnedDir(dir);
          throw new BrainError(
            'provider_unavailable',
            'Codex supervisor closed during startup.',
            502,
            false,
          );
        }

        // Avoid unhandled pipe errors crashing the brain server.
        if (child.stdin) {
          child.stdin.on('error', () => {});
        }
        if (child.stderr) {
          child.stderr.on('error', () => {});
          child.stderr.on('data', (chunk) => {
            stderrBytes += chunk.byteLength;
          });
        }

        // Wait boundedly for spawn event or early error/exit.
        await new Promise((resolve, reject) => {
          let settled = false;
          const timer = setTimeout(() => {
            if (settled) {
              return;
            }
            settled = true;
            child.removeListener('spawn', onSpawn);
            child.removeListener('error', onError);
            child.removeListener('exit', onExit);
            const err = new BrainError(
              'provider_unavailable',
              'Codex app-server spawn timed out.',
              504,
              false,
            );
            err.reason = 'startup_timeout';
            reject(err);
          }, effectiveLimits.startupTimeoutMs);
          if (typeof timer.unref === 'function') {
            timer.unref();
          }

          const finish = (err = null) => {
            if (settled) {
              return;
            }
            settled = true;
            clearTimeout(timer);
            child.removeListener('spawn', onSpawn);
            child.removeListener('error', onError);
            child.removeListener('exit', onExit);
            if (err) {
              reject(err);
            } else {
              resolve();
            }
          };

          const onSpawn = () => finish();
          const onError = () => finish(
            new BrainError(
              'provider_unavailable',
              'Codex app-server failed to start.',
              502,
              false,
            ),
          );
          const onExit = () => finish(
            new BrainError(
              'provider_unavailable',
              'Codex app-server exited before becoming ready.',
              502,
              false,
            ),
          );

          child.once('spawn', onSpawn);
          child.once('error', onError);
          child.once('exit', onExit);
        });

        const onManagedExit = () => {
          if (activeChild === child) {
            activeChild = null;
          }
          if (state === 'running' || state === 'starting') {
            state = 'closed';
            void cleanupOwnedDir(dir);
          }
        };

        if (child.exitCode !== null || child.signalCode !== null) {
          onManagedExit();
          await cleanupOwnedDir(dir);
          throw new BrainError(
            'provider_unavailable',
            'Codex app-server exited before becoming ready.',
            502,
            false,
          );
        }

        child.once('exit', onManagedExit);

        if (state !== 'starting') {
          await close();
          throw new BrainError(
            'provider_unavailable',
            'Codex supervisor closed during startup.',
            502,
            false,
          );
        }

        state = 'running';
        return Object.freeze({
          child,
          cwd: dir,
          version: versionInfo,
        });
      } catch (err) {
        if (state !== 'closed' && state !== 'stopping') {
          await close();
        } else if (closePromise) {
          await closePromise;
        }
        throw err;
      }
    })();

    return startPromise;
  };

  return Object.freeze({
    get state() {
      return state;
    },
    get versionInfo() {
      return lastVersionInfo;
    },
    get ownedCwd() {
      return ownedCwd;
    },
    get stderrBytes() {
      return stderrBytes;
    },
    get limits() {
      return effectiveLimits;
    },
    probeVersion,
    start,
    close,
  });
}
