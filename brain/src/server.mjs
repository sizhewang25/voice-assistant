import { createCodexProvider } from './codex/provider.mjs';
import { loadConfig } from './config.mjs';
import { createBrainServer } from './http_server.mjs';
import {
  createOllamaProvider,
  createUnconfiguredProvider,
} from './ollama_provider.mjs';

function createConfiguredProvider(config) {
  if (config.providerMode === 'ollama') {
    return createOllamaProvider({
      baseUrl: config.ollamaBaseUrl,
      model: config.ollamaModel,
      think: config.ollamaThink,
      numPredict: config.ollamaNumPredict,
      numCtx: config.ollamaNumCtx,
      timeoutMs: config.limits.upstreamTimeoutMs,
      headerTimeoutMs: config.limits.upstreamHeaderTimeoutMs,
      firstContentTimeoutMs: config.limits.upstreamFirstContentTimeoutMs,
      idleTimeoutMs: config.limits.upstreamIdleTimeoutMs,
      maxLineBytes: config.limits.maxUpstreamLineBytes,
      maxContextMessages: config.limits.maxContextMessages,
      maxContextChars: config.limits.maxContextChars,
    });
  }
  if (config.providerMode === 'codex') {
    // Uses the default built-in unverified policy verifier: no env bypass exists.
    return createCodexProvider({
      binaryPath: config.codexBinaryPath,
      binarySha256: config.codexBinarySha256,
      limits: config.limits,
    });
  }
  return createUnconfiguredProvider();
}

function main() {
  let config;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    process.stderr.write(`Configuration error: ${error.message}\n`);
    process.exitCode = 1;
    return;
  }

  const provider = createConfiguredProvider(config);

  const brain = createBrainServer({
    provider,
    limits: config.limits,
    onLog: (entry) => {
      process.stdout.write(`${JSON.stringify(entry)}\n`);
    },
  });

  brain.server.on('error', () => {
    process.stderr.write('Brain server failed to bind or encountered a socket error.\n');
    void brain.close().finally(() => {
      process.exitCode = 1;
    });
  });

  brain.server.listen(config.port, config.host, () => {
    let mode = 'unconfigured (returns auth_not_configured)';
    if (config.providerMode === 'ollama') {
      mode = 'ollama provider configured';
    } else if (config.providerMode === 'codex') {
      mode = 'codex provider selected (unverified runtime; returns codex_runtime_unverified)';
    }
    process.stdout.write(
      `Brain server listening on http://${config.host}:${config.port} (${mode})\n`,
    );
  });

  let shuttingDown = false;
  const handleShutdown = () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    void brain.close().then(() => {
      process.exit(0);
    });
  };

  process.once('SIGINT', handleShutdown);
  process.once('SIGTERM', handleShutdown);
}

main();
