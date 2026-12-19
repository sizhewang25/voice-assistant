import { loadConfig } from './config.mjs';
import { createBrainServer } from './http_server.mjs';
import {
  createOllamaProvider,
  createUnconfiguredProvider,
} from './ollama_provider.mjs';

function main() {
  let config;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    process.stderr.write(`Configuration error: ${error.message}\n`);
    process.exitCode = 1;
    return;
  }

  const provider = config.providerConfigured
    ? createOllamaProvider({
      baseUrl: config.ollamaBaseUrl,
      model: config.ollamaModel,
      timeoutMs: config.limits.upstreamTimeoutMs,
      idleTimeoutMs: config.limits.upstreamIdleTimeoutMs,
      maxLineBytes: config.limits.maxUpstreamLineBytes,
    })
    : createUnconfiguredProvider();

  const brain = createBrainServer({
    provider,
    limits: config.limits,
  });

  brain.server.on('error', () => {
    process.stderr.write('Brain server failed to bind or encountered a socket error.\n');
    brain.store.shutdown();
    process.exitCode = 1;
  });

  brain.server.listen(config.port, config.host, () => {
    const mode = provider.configured
      ? 'ollama provider configured'
      : 'unconfigured (returns auth_not_configured)';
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
