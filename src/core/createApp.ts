import { Client, GatewayIntentBits, OverwriteType, Options, Partials, type OverwriteResolvable } from 'discord.js';
import { buildCommandMap } from '../commands';
import { buildComponentMap } from '../components';
import { applySemanticColors } from '../config/constants';
import type { Env } from '../config/env';
import { setBotOwners } from '../config/owners';
import { checkDatabase, createPrismaClient } from '../database/client';
import { createPrismaRepositories } from '../database/repositories/prismaRepositories';
import { AutoModService } from '../modules/automod/AutoModService';
import { BoostService } from '../modules/boosts/BoostService';
import { CaseService } from '../modules/cases/CaseService';
import { MediaCleanupService } from '../modules/chat/MediaCleanupService';
import { SuspectService } from '../modules/chat/SuspectService';
import { GiveawayService } from '../modules/giveaways/GiveawayService';
import { AuditLogCorrelator } from '../modules/guard/attribution/AuditLogCorrelator';
import { IncidentManager } from '../modules/guard/enforcement/IncidentManager';
import { GuardConfigService } from '../modules/guard/GuardConfigService';
import { GuardReporter } from '../modules/guard/GuardReporter';
import { GuardService } from '../modules/guard/GuardService';
import { SecurityEventProcessor } from '../modules/guard/SecurityEventProcessor';
import { TrustService } from '../modules/guard/TrustService';
import { ActivityLogger } from '../modules/logging/ActivityLogger';
import { AuditLogFeed } from '../modules/logging/AuditLogFeed';
import { setBranding } from '../modules/logging/embeds';
import { LogChannelService } from '../modules/logging/LogChannelService';
import { LogDispatcher } from '../modules/logging/LogDispatcher';
import { ModerationService } from '../modules/moderation/ModerationService';
import { YargiService } from '../modules/moderation/YargiService';
import { PlaylistService } from '../modules/playlists/PlaylistService';
import { RulesService } from '../modules/rules/RulesService';
import { ResourceService, SettingsService } from '../modules/settings/SettingsService';
import { LAYOUT } from '../modules/setup/layout';
import { buildOverwrites, type RoleIds } from '../modules/setup/permissions';
import { SetupService } from '../modules/setup/SetupService';
import { StatisticsService } from '../modules/statistics/StatisticsService';
import { RoomManager } from '../modules/tempVoice/RoomManager';
import { TempVoiceService } from '../modules/tempVoice/TempVoiceService';
import { TicketService } from '../modules/tickets/TicketService';
import { WelcomeService } from '../modules/welcome/WelcomeService';
import { CooldownService } from '../services/CooldownService';
import { HealthService } from '../services/HealthService';
import { SelfActionRegistry } from '../services/SelfActionRegistry';
import type { Logger } from '../utils/logger';
import type { App } from './App';
import { AccessService, OCEAN_ROLES, roleKey } from './permissions/access';

type IntentEnv = Pick<Env, 'ENABLE_GUILD_MEMBERS_INTENT' | 'ENABLE_MESSAGE_LOGS' | 'ENABLE_PREFIX_COMMANDS'> & {
  ENABLE_MEDIA_CLEANUP?: boolean;
  ENABLE_MESSAGE_CONTENT?: boolean;
};

export function needsMessageContent(env: IntentEnv): boolean {
  return Boolean(env.ENABLE_MESSAGE_LOGS || env.ENABLE_PREFIX_COMMANDS || env.ENABLE_MEDIA_CLEANUP || env.ENABLE_MESSAGE_CONTENT);
}

export function gatewayIntents(env: IntentEnv): GatewayIntentBits[] {
  const intents = [
    GatewayIntentBits.Guilds, // channels, roles, guild updates
    GatewayIntentBits.GuildVoiceStates, // join-to-create rooms
    GatewayIntentBits.GuildModeration, // audit log entries + bans
  ];
  // Privileged: only requested when explicitly enabled.
  if (env.ENABLE_GUILD_MEMBERS_INTENT) intents.push(GatewayIntentBits.GuildMembers);
  // Transcripts, demo links, Auto Guard, prefix commands and message logs read message content (privileged).
  if (needsMessageContent(env)) intents.push(GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent);
  return intents;
}

/** Wires every service together. Nothing connects to Discord until `client.login`. */
export function createApp(env: Env, logger: Logger): App {
  setBotOwners(env.BOT_OWNER_IDS);
  applySemanticColors(env.OCEAN_SEMANTIC_COLORS);
  setBranding({ logoUrl: env.OCEAN_LOGO_URL ?? null });
  const client = new Client({
    intents: gatewayIntents(env),
    partials: [Partials.GuildMember, Partials.User],
    makeCache: Options.cacheWithLimits({
      ...Options.DefaultMakeCacheSettings,
      // Message logs need recent messages cached to show deleted/edited content.
      MessageManager: env.ENABLE_MESSAGE_LOGS ? 200 : 0,
      ReactionManager: 0,
      PresenceManager: 0,
      GuildStickerManager: 0,
      GuildEmojiManager: 0,
    }),
    allowedMentions: { parse: [], repliedUser: false },
  });

  const prisma = createPrismaClient(logger);
  const repos = createPrismaRepositories(prisma);
  const selfActions = new SelfActionRegistry();
  const cooldowns = new CooldownService();
  const health = new HealthService(client, () => checkDatabase(prisma), logger);

  const settings = new SettingsService(repos.settings, logger.child({ module: 'settings' }));
  const resources = new ResourceService(repos.resources);
  const access = new AccessService(resources, settings);

  const logChannels = new LogChannelService(repos.logChannels, repos.guard, selfActions, logger.child({ module: 'logs' }));
  const logDispatcher = new LogDispatcher(client, logChannels, logger.child({ module: 'dispatcher' }), env.LOG_FLUSH_INTERVAL_MS);
  logChannels.attachDispatcher(logDispatcher);
  logChannels.setStaffOverwriteProvider(async (guild, channelName) => {
    const roleIds: RoleIds = {};
    for (const role of OCEAN_ROLES) roleIds[role] = await resources.id(guild.id, roleKey(role));
    const spec = LAYOUT.flatMap((category) => category.channels).find((channel) => channel.name === channelName) ?? LAYOUT.find((c) => c.key === 'category:staff');
    if (!spec) return [];
    return buildOverwrites(guild, spec.access, roleIds).filter(
      (overwrite): overwrite is OverwriteResolvable & { id: string } => overwrite.type === OverwriteType.Role && overwrite.id !== guild.roles.everyone.id,
    );
  });
  const auditFeed = new AuditLogFeed(logDispatcher, logChannels, logger.child({ module: 'auditFeed' }));
  const activity = new ActivityLogger(logDispatcher, logChannels, logger.child({ module: 'activity' }));

  const tempVoice = new TempVoiceService(repos.tempVoice, selfActions, logger.child({ module: 'tempVoice' }), {
    creationConcurrency: env.ROOM_CREATION_CONCURRENCY,
  });
  tempVoice.setNameTemplateResolver(async (guildId) => (await settings.get(guildId)).voice.nameTemplate);
  const rooms = new RoomManager(tempVoice, repos.tempVoice, logger.child({ module: 'rooms' }));
  const voiceLog = (guildId: string, embed: Parameters<LogDispatcher['enqueue']>[2]) => logDispatcher.enqueue(guildId, 'VOICE', embed);
  tempVoice.setLogSink(voiceLog);
  rooms.setLogSink(voiceLog);

  const suspects = new SuspectService(repos.suspects, logger.child({ module: 'suspects' }));
  const mediaCleanup = new MediaCleanupService(
    {
      channelIds: env.MEDIA_CLEANUP_CHANNEL_IDS,
      delayMs: env.MEDIA_CLEANUP_DELAY_SEC * 1000,
      isSuspect: (guildId, userId) => suspects.isSuspect(guildId, userId),
    },
    logger.child({ module: 'mediaCleanup' }),
  );

  const guardLogger = logger.child({ module: 'guard' });
  const guardConfig = new GuardConfigService(repos.guard);
  const trust = new TrustService(repos.guard);
  const correlator = new AuditLogCorrelator({ windowMs: env.AUDIT_CORRELATION_WINDOW_MS, fetchLimit: env.AUDIT_FETCH_LIMIT }, guardLogger);
  const incidents = new IncidentManager(repos.guard, guardLogger);
  const reporter = new GuardReporter(logDispatcher, repos.guard, guardLogger);
  const processor = new SecurityEventProcessor({ config: guardConfig, trust, repo: repos.guard, incidents, reporter, logger: guardLogger, health });
  const cases = new CaseService(repos.cases, logger.child({ module: 'cases' }));
  const moderation = new ModerationService(processor, logger.child({ module: 'moderation' }), selfActions);
  moderation.setLogSink((guildId, embed, kind) => logDispatcher.enqueue(guildId, kind, embed));
  moderation.setCaseRecorder((input) => cases.record(input));
  const yargi = new YargiService(repos.yargi, logger.child({ module: 'permaban' }));
  yargi.setLogSink((guildId, embed) => logDispatcher.enqueue(guildId, 'MEMBER', embed));
  const guard = new GuardService(processor, correlator, guardConfig, repos.guard, logChannels, selfActions, guardLogger);
  guard.setFetchedEntryListener((guild, entry) => auditFeed.handle(guild, entry));

  const tickets = new TicketService(repos.tickets, settings, resources, access, logChannels, logDispatcher, selfActions, logger.child({ module: 'tickets' }));
  const rules = new RulesService(settings, resources, logger.child({ module: 'rules' }));
  const welcome = new WelcomeService(settings, resources, access, logger.child({ module: 'welcome' }));
  const statistics = new StatisticsService(settings, resources, selfActions, logger.child({ module: 'statistics' }), env.ENABLE_GUILD_MEMBERS_INTENT);
  const boosts = new BoostService(repos.boosts, settings, resources, logger.child({ module: 'boosts' }));
  const giveaways = new GiveawayService(repos.giveaways, logger.child({ module: 'giveaways' }));
  giveaways.attach(client);
  const playlists = new PlaylistService(repos.playlists, resources, logger.child({ module: 'playlists' }));
  const automod = new AutoModService(settings, access, trust, repos.guard, logDispatcher, logger.child({ module: 'automod' }));

  const setup = new SetupService(
    settings,
    resources,
    logChannels,
    selfActions,
    {
      memberCounts: (guild) => statistics.counts(guild),
      publishTicketPanel: (guild) => tickets.publishPanel(guild),
      publishRules: (guild) => rules.publish(guild),
      setupVoice: async (guild, categoryId) => {
        const existing = await tempVoice.getConfig(guild.id);
        const result = await tempVoice.setup(guild, {
          categoryId,
          emptyDeleteDelaySec: existing?.emptyDeleteDelaySec ?? 10,
          ownerGraceSec: existing?.ownerGraceSec ?? 30,
          maxRoomsPerMember: existing?.maxRoomsPerMember ?? 1,
          defaultUserLimit: existing?.defaultUserLimit ?? 0,
          panel: false,
        });
        await resources.set(guild.id, 'channel:voice-creator', 'VOICE', result.config.creatorChannelId);
        return `Create Channel ${result.createdCreator ? 'created' : 'ready'}: <#${result.config.creatorChannelId}>`;
      },
      setupModeration: async (guild, actorId) => {
        const { logs, warnings } = await guard.setup(guild, actorId);
        if (logs.failed.length > 0) throw new Error(logs.failed.map((f) => f.reason).join(', '));
        return `Auto Guard enabled${warnings.length > 0 ? ` (${warnings.length} warning${warnings.length === 1 ? '' : 's'})` : ''}`;
      },
    },
    logger.child({ module: 'setup' }),
  );

  return {
    client,
    env,
    logger,
    prisma,
    repos,
    selfActions,
    cooldowns,
    health,
    logChannels,
    logDispatcher,
    auditFeed,
    activity,
    tempVoice,
    rooms,
    mediaCleanup,
    suspects,
    guard,
    guardConfig,
    trust,
    correlator,
    incidents,
    processor,
    reporter,
    moderation,
    yargi,
    cases,
    settings,
    resources,
    access,
    setup,
    tickets,
    rules,
    welcome,
    statistics,
    boosts,
    giveaways,
    playlists,
    automod,
    commands: buildCommandMap(),
    components: buildComponentMap(),
  };
}
