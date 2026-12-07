import { config as loadDotenv } from 'dotenv';
import { Client, Events } from 'discord.js';
import { OllamaClient } from './ai/ollama.js';
import { handleDmMessage } from './bot/dm-emergency-handler.js';
import {
  DISCORD_GATEWAY_INTENTS,
  DISCORD_GATEWAY_PARTIALS,
  attachShardLifecycleListeners,
  createConversationGatewayRuntime,
} from './bot/gateway-message-handler.js';
import type { ConversationGatewayRuntime } from './bot/gateway-message-handler.js';
import { handleInteraction } from './bot/interaction-router.js';
import type { BotDependencies } from './bot/types.js';
import { PHASE2A_DEFAULTS } from './config/defaults.js';
import { loadConfig, resolveDatabasePaths } from './config/environment.js';
import type { AppConfig } from './config/environment.js';
import { AuditLog } from './memory/audit-log.js';
import { BotStateStore } from './memory/bot-state.js';
import { ChannelAllowlistStore } from './memory/channel-allowlist.js';
import { closeDatabase, openDatabase } from './memory/database.js';
import type { DatabaseConnection } from './memory/database.js';
import { GuildSettingsStore } from './memory/guild-settings.js';
import { MemberPrivacyStore } from './memory/member-privacy.js';
import { EmergencyStopService } from './services/emergency-stop.js';
import { InstanceLock } from './services/instance-lock.js';
import { LocalControlServer } from './services/local-control-server.js';
import { createShutdownController } from './services/shutdown-controller.js';
import type { ShutdownController } from './services/shutdown-controller.js';
import { DiscordStartupError, isAppError } from './utils/errors.js';
import { createLogger } from './utils/logger.js';

async function main(): Promise<void> {
  loadDotenv({ quiet: true });

  let config: AppConfig;
  try {
    config = loadConfig();
  } catch (error) {
    if (isAppError(error)) {
      process.stderr.write(`\nAYYOO BOT cannot start.\n\n${error.message}\n\n`);
      process.stderr.write('Copy .env.example to .env and fill in the missing values.\n\n');
      process.exitCode = 1;
      return;
    }
    throw error;
  }

  const logger = createLogger(config.logLevel, { pretty: config.nodeEnv !== 'production' });
  const startedAt = Date.now();

  if (process.env.SAFETY_FILTER_ENABLED !== undefined) {
    logger.warn(
      'SAFETY_FILTER_ENABLED is obsolete and ignored — the deterministic safety filter is always active.',
    );
  }

  if (!config.discord.ownerId) {
    logger.warn(
      'DISCORD_OWNER_ID is not set — owner DM emergency trigger and cross-guild owner overrides are disabled. Local CLI emergency control remains active.',
    );
  }

  const paths = resolveDatabasePaths(config.database.path);

  // Explicit ownership tracking so every failure after acquisition releases exactly what
  // was successfully created (never resources that were never initialized), and the lock is
  // released LAST — only once partially-initialized services can no longer be active.
  const instanceLock = paths.instanceLockPath
    ? new InstanceLock({ lockPath: paths.instanceLockPath, logger })
    : undefined;

  let db: DatabaseConnection | undefined;
  let controlServer: LocalControlServer | undefined;
  let externalWatch: ReturnType<typeof setInterval> | undefined;
  let conversationRuntime: ConversationGatewayRuntime | undefined;
  let client: Client | undefined;
  let shutdown: ShutdownController | undefined;
  let lockReleased = false;
  const releaseLock = (): void => {
    if (instanceLock && !lockReleased) {
      lockReleased = true;
      instanceLock.release();
    }
  };

  try {
    // 1. Atomic single-instance ownership BEFORE opening the database or starting any service.
    if (instanceLock) {
      try {
        instanceLock.acquire();
      } catch (error) {
        logger.fatal({ err: error }, 'another AYYOO BOT instance is already running; exiting');
        logger.flush();
        process.exit(1);
        return;
      }

      // If ownership is later reclaimed by a replacement process, fail fast: no new work,
      // no delivery, controlled fatal shutdown.
      instanceLock.onOwnershipLost(() => {
        logger.fatal('single-instance lock ownership lost; forcing fatal shutdown');
        shutdown?.requestExit('ownership_lost', 1);
      });
    }

    // 2. Database + stores + emergency stop + Ollama.
    db = openDatabase({ path: paths.dbPath });
    const sentinelPath = paths.sentinelPath;
    const challengeFilePath = paths.challengeFilePath;
    const runtimeFilePath = paths.runtimeFilePath;

    const guildSettings = new GuildSettingsStore(db);
    const channelAllowlist = new ChannelAllowlistStore(db, guildSettings);
    const memberPrivacy = new MemberPrivacyStore(db, guildSettings);
    const botState = new BotStateStore(db);
    const audit = new AuditLog(db);
    const emergencyStop = new EmergencyStopService(botState, audit, {
      ...(sentinelPath ? { sentinelPath } : {}),
      ...(challengeFilePath ? { challengeFilePath } : {}),
      db,
      logger,
    });
    const ollama = new OllamaClient(config.ollama, logger);

    emergencyStop.onHalt(() => {
      ollama.abortAll('global emergency stop active');
    });
    emergencyStop.onResume(() => {
      ollama.clearHealthCache();
    });

    // 3. Local control server.
    controlServer = new LocalControlServer(emergencyStop, {
      ...(runtimeFilePath ? { runtimeFilePath } : {}),
      dbPath: config.database.path,
      startedAt,
      logger,
    });
    await controlServer.start();

    externalWatch = setInterval(() => {
      emergencyStop.syncExternalHalt();
    }, PHASE2A_DEFAULTS.externalLockWatchIntervalMs);
    externalWatch.unref();

    // 4. Conversation runtime (fenced by the instance lock).
    conversationRuntime = createConversationGatewayRuntime({
      config,
      logger,
      db,
      guildSettings,
      channelAllowlist,
      memberPrivacy,
      emergencyStop,
      ollama,
      ...(instanceLock ? { instanceLock } : {}),
    });

    if (
      conversationRuntime.startupRateReconcile.reconciledAmbiguous > 0 ||
      conversationRuntime.startupRateReconcile.prunedExpired > 0
    ) {
      logger.info(
        conversationRuntime.startupRateReconcile,
        'reconciled autonomous rate limiter window on startup',
      );
    }

    const deps: BotDependencies = {
      config,
      logger,
      db,
      guildSettings,
      channelAllowlist,
      memberPrivacy,
      botState,
      audit,
      emergencyStop,
      ollama,
      conversationHooks: conversationRuntime.conversationHooks,
      entertainmentService: conversationRuntime.entertainmentService,
      startedAt,
    };

    // 5. Discord client + listeners.
    client = new Client({
      intents: [...DISCORD_GATEWAY_INTENTS],
      partials: [...DISCORD_GATEWAY_PARTIALS],
    });

    const activeClient = client;
    activeClient.once(Events.ClientReady, (ready) => {
      logger.info({ user: ready.user.tag, guilds: ready.guilds.cache.size }, 'AYYOO BOT connected');

      const stop = emergencyStop.status();
      if (stop.active) {
        logger.warn({ since: stop.since, reason: stop.reason }, 'global emergency stop is ACTIVE');
      }

      // Deliberately not awaited: a dead Ollama must never delay or break startup.
      void ollama.health().then((health) => {
        if (health.available) {
          logger.info(
            { version: health.version, model: health.model, modelPresent: health.modelPresent },
            'Ollama reachable',
          );
          if (!health.modelPresent) {
            logger.warn({ model: health.model }, 'configured model is not pulled in Ollama');
          }
        } else {
          logger.warn({ error: health.error, model: health.model }, 'Ollama unavailable — AYYOO stays silent, bot keeps running');
        }
      });
    });

    // 6. Idempotent shutdown controller (shared by every fatal/terminal caller).
    shutdown = createShutdownController(
      {
        logger,
        clearTimers: () => clearInterval(externalWatch),
        disposeRuntime: () => conversationRuntime?.dispose(),
        stopControlServer: () => controlServer?.stop() ?? Promise.resolve(),
        destroyClient: () => activeClient.destroy(),
        closeDatabase: () => {
          if (db) closeDatabase(db);
          releaseLock();
        },
      },
      { exit: (code) => process.exit(code) },
    );

    attachShardLifecycleListeners(activeClient, {
      logger,
      emergencyStop,
      onFatalShutdown: (reason) => shutdown?.requestExit(reason, 1),
    });

    activeClient.on(Events.InteractionCreate, (interaction) => {
      void handleInteraction(interaction, deps).catch((error: unknown) => {
        logger.error({ err: error }, 'interaction handler crashed');
      });
    });

    conversationRuntime.attachGatewayListeners(activeClient, {
      onDirectMessage: (message) => handleDmMessage(message, deps),
    });

    activeClient.on(Events.Error, (error) => logger.error({ err: error }, 'discord client error'));
    activeClient.on(Events.Warn, (message) => logger.warn({ message }, 'discord client warning'));

    process.on('SIGINT', () => shutdown?.requestExit('SIGINT', 0));
    process.on('SIGTERM', () => shutdown?.requestExit('SIGTERM', 0));
    process.on('unhandledRejection', (reason) => logger.error({ err: reason }, 'unhandled promise rejection'));
    process.on('uncaughtException', (error) => {
      // An uncaught exception leaves the process in an undefined state. Log it, then request the
      // SAME idempotent shutdown every other caller uses (never a second, racing cleanup), and
      // exit non-zero only after that single sequence settles so a supervisor can restart cleanly.
      logger.fatal({ err: error }, 'uncaught exception — forcing shutdown');
      shutdown?.requestExit('uncaughtException', 1);
    });

    // 7. Discord login (the last fallible startup step).
    try {
      await activeClient.login(config.discord.token);
    } catch (error) {
      throw new DiscordStartupError(
        'Discord rejected the login. Check DISCORD_TOKEN in .env (it may be revoked or from another application).',
        { cause: error },
      );
    }
  } catch (error) {
    // Best-effort cleanup of everything created so far, in reverse order. Each guard ensures
    // we never touch a resource that was never successfully initialized. The instance lock is
    // released last, after services that could still be active have been torn down.
    if (externalWatch) clearInterval(externalWatch);
    if (conversationRuntime) {
      try {
        conversationRuntime.dispose();
      } catch (cleanupError) {
        logger.error({ err: cleanupError }, 'startup cleanup: dispose runtime failed');
      }
    }
    if (controlServer) {
      try {
        await controlServer.stop();
      } catch (cleanupError) {
        logger.error({ err: cleanupError }, 'startup cleanup: stop control server failed');
      }
    }
    if (client) {
      try {
        await client.destroy();
      } catch (cleanupError) {
        logger.error({ err: cleanupError }, 'startup cleanup: destroy client failed');
      }
    }
    if (db) {
      try {
        closeDatabase(db);
      } catch (cleanupError) {
        logger.error({ err: cleanupError }, 'startup cleanup: close database failed');
      }
    }
    releaseLock();
    throw error;
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`\nAYYOO BOT failed to start: ${error instanceof Error ? error.message : String(error)}\n\n`);
  process.exitCode = 1;
});