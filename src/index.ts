import { RETENTION_SWEEP_INTERVAL_MS, STALE_SWEEP_INTERVAL_MS } from './config/constants';

const STATISTICS_TICK_MS = 5 * 60 * 1000;
import { loadEnv, type Env } from './config/env';
import type { App } from './core/App';
import { createApp } from './core/createApp';
import { registerEvents } from './events';
import { deployCommands } from './services/commandDeployer';
import { fetchPrivilegedIntents, fitToPrivilegedIntents } from './services/privilegedIntents';
import { createLogger, type Logger } from './utils/logger';

function startBackgroundJobs(app: App): () => void {
  const staleSweep = setInterval(() => {
    for (const guild of app.client.guilds.cache.values()) {
      app.tempVoice.sweep(guild).catch((error: unknown) => app.logger.warn({ err: error, guildId: guild.id }, 'Temporary voice sweep failed'));
    }
  }, STALE_SWEEP_INTERVAL_MS);
  const retention = setInterval(() => {
    void app.guard.maintenance(app.client.guilds.cache.values());
    void app.tickets.purgeTranscripts();
    void (async () => {
      for (const guild of app.client.guilds.cache.values()) {
        const days = (await app.settings.get(guild.id)).logging.commandAuditRetentionDays;
        await app.repos.commandAudit.purgeBefore(guild.id, new Date(Date.now() - days * 86_400_000)).catch(() => 0);
      }
    })();
  }, RETENTION_SWEEP_INTERVAL_MS);
  // Statistics reconciliation: each guild is refreshed at its configured interval.
  const lastReconcile = new Map<string, number>();
  const statistics = setInterval(() => {
    void (async () => {
      for (const guild of app.client.guilds.cache.values()) {
        const minutes = (await app.settings.get(guild.id)).statistics.reconcileMinutes;
        if (Date.now() - (lastReconcile.get(guild.id) ?? 0) < minutes * 60_000) continue;
        lastReconcile.set(guild.id, Date.now());
        app.statistics.schedule(guild, 1_000);
      }
    })().catch((error: unknown) => app.logger.warn({ err: error }, 'Statistics reconciliation failed'));
  }, STATISTICS_TICK_MS);
  staleSweep.unref();
  retention.unref();
  statistics.unref();
  return () => {
    clearInterval(staleSweep);
    clearInterval(retention);
    clearInterval(statistics);
  };
}

const isDisallowedIntents = (error: unknown): boolean => error instanceof Error && /disallowed intents/i.test(error.message);

/** Builds the app, connects to the database and logs in. Cleans up after itself when login fails. */
async function boot(env: Env, logger: Logger): Promise<App> {
  const app = createApp(env, logger);
  await app.prisma.$connect();
  registerEvents(app);
  app.client.on('error', (error) => logger.error({ err: error }, 'Discord client error'));
  app.client.on('shardDisconnect', (event, shardId) => logger.warn({ code: event.code, shardId }, 'Gateway connection lost'));
  app.client.on('shardReconnecting', (shardId) => logger.info({ shardId }, 'Gateway reconnecting'));
  try {
    await app.client.login(env.DISCORD_TOKEN);
    return app;
  } catch (error) {
    await app.client.destroy().catch(() => undefined);
    await app.prisma.$disconnect().catch(() => undefined);
    throw error;
  }
}

/**
 * Logs in with only the privileged intents enabled in the Developer Portal.
 * If Discord still refuses (the portal could not be read, or a switch changed
 * meanwhile), starts once more without any privileged intent so that temp
 * rooms, Guard and slash commands keep running.
 */
async function bootWithFallback(configured: Env, logger: Logger): Promise<App> {
  let env = configured;
  const available = await fetchPrivilegedIntents(configured.DISCORD_TOKEN);
  if (available) {
    const fitted = fitToPrivilegedIntents(configured, available);
    for (const warning of fitted.warnings) logger.warn(warning);
    env = fitted.env;
  } else {
    logger.warn('Discord application settings could not be read; intents will be checked while connecting.');
  }

  try {
    return await boot(env, logger);
  } catch (error) {
    if (!isDisallowedIntents(error)) throw error;
    const bare = { ...env, ENABLE_PREFIX_COMMANDS: false, ENABLE_MESSAGE_LOGS: false, ENABLE_MEDIA_CLEANUP: false, ENABLE_MESSAGE_CONTENT: false, ENABLE_GUILD_MEMBERS_INTENT: false };
    logger.warn(
      'Discord refused the privileged intents (4014). Ocean is starting without prefix commands, message content features, message logs and member features. ' +
        'Enable "Message Content Intent" and "Server Members Intent" in Developer Portal → Bot → Privileged Gateway Intents.',
    );
    return boot(bare, logger);
  }
}

async function main(): Promise<void> {
  const env = loadEnv();
  const logger = createLogger(env.LOG_LEVEL, env.NODE_ENV === 'development');

  if (env.AUTO_DEPLOY_COMMANDS) {
    await deployCommands({ token: env.DISCORD_TOKEN, clientId: env.DISCORD_CLIENT_ID, guildId: env.DEV_GUILD_ID }, logger).catch((error: unknown) =>
      logger.error({ err: error }, 'Slash commands could not be registered automatically; try `npm run deploy-commands`'),
    );
  }

  const app = await bootWithFallback(env, logger);
  logger.info('Connected to the database and Discord');
  app.logDispatcher.start();
  app.health.listen(env.HEALTH_PORT);
  const stopJobs = startBackgroundJobs(app);

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down…');
    const force = setTimeout(() => process.exit(1), 10_000);
    force.unref();
    stopJobs();
    app.tempVoice.shutdown();
    app.mediaCleanup.shutdown();
    app.statistics.shutdown();
    app.giveaways.shutdown();
    app.logChannels.shutdown();
    await app.logDispatcher.stop().catch(() => undefined);
    await app.health.close().catch(() => undefined);
    await app.client.destroy().catch(() => undefined);
    await app.prisma.$disconnect().catch(() => undefined);
    logger.info('Ocean stopped');
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('unhandledRejection', (reason) => logger.error({ err: reason }, 'Unhandled promise rejection'));
  process.on('uncaughtException', (error) => {
    logger.fatal({ err: error }, 'Uncaught exception');
    void shutdown('uncaughtException');
  });
}

main().catch((error: unknown) => {
  // eslint-disable-next-line no-console
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
