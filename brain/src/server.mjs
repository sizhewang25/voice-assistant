import { createCodexSshProvider } from './codex_ssh_provider.mjs';
import { loadConfig } from './config.mjs';
import { createBrainServer } from './http_server.mjs';
import {
  createOllamaProvider,
  createUnconfiguredProvider,
} from './ollama_provider.mjs';
import {
  createOpenAiSttProvider,
  createUnconfiguredSttProvider,
} from './stt_provider.mjs';

function main() {
  let config;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    process.stderr.write(`Configuration error: ${error.message}\n`);
    process.exitCode = 1;
    return;
  }

  const writeLog = (entry) => {
    process.stdout.write(`${JSON.stringify(entry)}\n`);
  };

  let provider;
  if (config.providerType === 'codex-ssh') {
    provider = createCodexSshProvider({
      target: config.codexSshTarget,
      remoteCwd: config.codexRemoteCwd,
      limits: {
        maxInputLength: config.limits.maxInputLength,
        maxAssistantChars: config.limits.maxAssistantChars,
        maxSessions: config.limits.maxSessions,
        maxRetainedTurnsPerSession: config.limits.maxRetainedTurnsPerSession,
        maxLineBytes: config.limits.maxUpstreamLineBytes,
        turnTimeoutMs: config.limits.upstreamTimeoutMs,
        turnIdleTimeoutMs: config.limits.upstreamIdleTimeoutMs,
      },
      onLog: writeLog,
    });
  } else if (config.providerType === 'ollama') {
    provider = createOllamaProvider({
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
  } else {
    provider = createUnconfiguredProvider();
  }

  const sttProvider = config.sttConfigured
    ? createOpenAiSttProvider({
        baseUrl: config.sttBaseUrl,
        apiKey: config.sttApiKey,
        defaultLanguage: config.sttLanguage,
        timeoutMs: config.limits.sttTimeoutMs,
        maxAudioBytes: config.limits.maxAudioBytes,
      })
    : createUnconfiguredSttProvider();

  const brain = createBrainServer({
    provider,
    sttProvider,
    limits: config.limits,
    onLog: writeLog,
  });

  brain.server.on('error', () => {
    process.stderr.write('Brain server failed to bind or encountered a socket error.\n');
    brain.store.shutdown();
    if (typeof provider.close === 'function') {
      void provider.close();
    }
    process.exitCode = 1;
  });

  brain.server.listen(config.port, config.host, () => {
    let mode = 'unconfigured (returns auth_not_configured)';
    if (config.providerType === 'codex-ssh') {
      mode = 'codex-ssh provider configured';
    } else if (provider.configured) {
      mode = 'ollama provider configured';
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
