import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { bootstrap } from './bootstrap.js';
import { ConfigError, loadConfig } from './config.js';
import { scheduleMaintenance } from './core/maintenance.js';
import { type EmbeddedGateway, planEmbeddedGateway, startEmbeddedGateway } from './gateway/embedded.js';
import { HttpDrain, runShutdown } from './ops/lifecycle.js';
import { installProcessHandlers } from './ops/process.js';
import { createServices } from './services.js';

/** Part of the shutdown budget kept for background work after the HTTP drain. */
const BACKGROUND_STOP_MS = 10_000;

async function main() {
  let config: ReturnType<typeof loadConfig>;
  let embedded: ReturnType<typeof planEmbeddedGateway>;
  try {
    // GATEWAY_EMBEDDED runs the messenger gateway in this process; the hub reaches it on localhost.
    embedded = planEmbeddedGateway(process.env);
    config = loadConfig(
      embedded ? { ...process.env, GATEWAY_URL: embedded.url, GATEWAY_TOKEN: embedded.token } : process.env,
    );
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }

  const services = createServices(config);
  const { logger } = services;
  installProcessHandlers({ logger, errors: services.ops.errors });
  await bootstrap(services);
  const stopMaintenance = scheduleMaintenance(services);
  // Notifications first, so the loops below wait for them instead of polling.
  services.listener.start();
  services.pendingRunner.start();
  services.analytics.start();
  if (config.jobs.enabled) await services.jobs.start();
  services.messaging.start();
  services.triggers.start();
  let gateway: EmbeddedGateway | undefined;
  if (embedded)
    gateway = await startEmbeddedGateway(embedded, logger, {
      listener: services.listener,
      capture: (error, context) => services.ops.errors.capture(error, { source: 'gateway', context }),
    });

  const app = createApp(services);
  const server = serve({ fetch: app.fetch, hostname: config.host, port: config.port }, (info) => {
    logger.info(
      { port: info.port, publicUrl: config.publicUrl, mcpUrl: config.mcpUrl, release: services.ops.release },
      'Manyplug hub is listening',
    );
  });

  const drain = new HttpDrain(server);

  // A deploy starts the new instance, moves traffic to it once /healthz answers, then sends
  // SIGTERM here: answer what is in flight, then stop background work and release what other
  // instances wait for (leases, messenger sessions), then close the pool. docs/OPERATIONS.md,
  // «Деплой без простоя».
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    const budgetMs = config.ops.shutdownTimeoutMs;
    logger.info({ signal, inFlight: drain.inFlight, budgetMs }, 'shutting down');
    services.ops.lifecycle.beginShutdown();
    stopMaintenance();
    await runShutdown({
      budgetMs,
      onStepError: (step, err) => logger.error({ err, step }, 'error during shutdown'),
      steps: [
        {
          name: 'http',
          // Background work below needs a few seconds of the budget (a job's graceful stop is 8 s).
          run: async (remainingMs) => {
            const result = await drain.close(Math.max(1_000, remainingMs - BACKGROUND_STOP_MS));
            if (!result.drained)
              logger.warn({ cut: result.left }, 'requests still running at shutdown were cut');
          },
        },
        { name: 'gateway', run: async () => gateway?.stop() },
        { name: 'services', run: () => services.close() },
      ],
    });
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
