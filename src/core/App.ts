import type { PrismaClient } from '@prisma/client';
import type { Client } from 'discord.js';
import type { Env } from '../config/env';
import type { Repositories } from '../database/repositories/types';
import type { AuditLogCorrelator } from '../modules/guard/attribution/AuditLogCorrelator';
import type { IncidentManager } from '../modules/guard/enforcement/IncidentManager';
import type { GuardConfigService } from '../modules/guard/GuardConfigService';
import type { GuardReporter } from '../modules/guard/GuardReporter';
import type { GuardService } from '../modules/guard/GuardService';
import type { SecurityEventProcessor } from '../modules/guard/SecurityEventProcessor';
import type { TrustService } from '../modules/guard/TrustService';
import type { ActivityLogger } from '../modules/logging/ActivityLogger';
import type { AuditLogFeed } from '../modules/logging/AuditLogFeed';
import type { LogChannelService } from '../modules/logging/LogChannelService';
import type { LogDispatcher } from '../modules/logging/LogDispatcher';
import type { ModerationService } from '../modules/moderation/ModerationService';
import type { YargiService } from '../modules/moderation/YargiService';
import type { MediaCleanupService } from '../modules/chat/MediaCleanupService';
import type { SuspectService } from '../modules/chat/SuspectService';
import type { RoomManager } from '../modules/tempVoice/RoomManager';
import type { TempVoiceService } from '../modules/tempVoice/TempVoiceService';
import type { CooldownService } from '../services/CooldownService';
import type { HealthService } from '../services/HealthService';
import type { SelfActionRegistry } from '../services/SelfActionRegistry';
import type { ComponentHandler, SlashCommand } from '../types/command';
import type { AutoModService } from '../modules/automod/AutoModService';
import type { BoostService } from '../modules/boosts/BoostService';
import type { CaseService } from '../modules/cases/CaseService';
import type { GiveawayService } from '../modules/giveaways/GiveawayService';
import type { PlaylistService } from '../modules/playlists/PlaylistService';
import type { RulesService } from '../modules/rules/RulesService';
import type { ResourceService, SettingsService } from '../modules/settings/SettingsService';
import type { SetupService } from '../modules/setup/SetupService';
import type { StatisticsService } from '../modules/statistics/StatisticsService';
import type { TicketService } from '../modules/tickets/TicketService';
import type { WelcomeService } from '../modules/welcome/WelcomeService';
import type { AccessService } from './permissions/access';
import type { Logger } from '../utils/logger';

/** Dependency container shared by commands, components and event handlers. */
export interface App {
  client: Client;
  env: Env;
  logger: Logger;
  prisma: PrismaClient;
  repos: Repositories;

  selfActions: SelfActionRegistry;
  cooldowns: CooldownService;
  health: HealthService;

  logChannels: LogChannelService;
  logDispatcher: LogDispatcher;
  auditFeed: AuditLogFeed;
  activity: ActivityLogger;

  tempVoice: TempVoiceService;
  rooms: RoomManager;
  mediaCleanup: MediaCleanupService;
  suspects: SuspectService;

  guard: GuardService;
  guardConfig: GuardConfigService;
  trust: TrustService;
  correlator: AuditLogCorrelator;
  incidents: IncidentManager;
  processor: SecurityEventProcessor;
  reporter: GuardReporter;

  moderation: ModerationService;
  yargi: YargiService;
  cases: CaseService;

  settings: SettingsService;
  resources: ResourceService;
  access: AccessService;
  setup: SetupService;
  tickets: TicketService;
  rules: RulesService;
  welcome: WelcomeService;
  statistics: StatisticsService;
  boosts: BoostService;
  giveaways: GiveawayService;
  playlists: PlaylistService;
  automod: AutoModService;

  commands: Map<string, SlashCommand>;
  components: Map<string, ComponentHandler>;
}
