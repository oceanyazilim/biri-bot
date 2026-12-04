import type { Client, Guild, GuildMember } from 'discord.js';
import { AccessService } from '../../src/core/permissions/access';
import { LogChannelService } from '../../src/modules/logging/LogChannelService';
import { LogDispatcher } from '../../src/modules/logging/LogDispatcher';
import { RulesService } from '../../src/modules/rules/RulesService';
import { ResourceService, SettingsService } from '../../src/modules/settings/SettingsService';
import { SetupService } from '../../src/modules/setup/SetupService';
import { StatisticsService } from '../../src/modules/statistics/StatisticsService';
import { TicketService } from '../../src/modules/tickets/TicketService';
import { SelfActionRegistry } from '../../src/services/SelfActionRegistry';
import { createSilentLogger } from '../../src/utils/logger';
import { asDiscord, FakeGuild, type FakeMember, type FakeTextChannel } from './discord';
import { createMemoryRepositories } from './memoryRepositories';

/**
 * Ocean services wired against in-memory repositories and the fake guild.
 * Mirrors createApp for the modules that do not depend on the gateway.
 */
export function createOceanHarness(options: { guild?: FakeGuild; repos?: ReturnType<typeof createMemoryRepositories> } = {}) {
  const guild = options.guild ?? new FakeGuild();
  const repos = options.repos ?? createMemoryRepositories();
  const logger = createSilentLogger();
  const selfActions = new SelfActionRegistry();
  const settings = new SettingsService(repos.settings, logger);
  const resources = new ResourceService(repos.resources);
  const access = new AccessService(resources, settings);
  const logChannels = new LogChannelService(repos.logChannels, repos.guard, selfActions, logger);
  const client = asDiscord<Client>({
    channels: {
      cache: guild.channels.cache,
      fetch: async (id: string) => guild.channels.cache.get(id) ?? null,
    },
  });
  const dispatcher = new LogDispatcher(client, logChannels, logger, 60_000);
  const tickets = new TicketService(repos.tickets, settings, resources, access, logChannels, dispatcher, selfActions, logger);
  const rules = new RulesService(settings, resources, logger);
  const statistics = new StatisticsService(settings, resources, selfActions, logger, false);
  const setup = new SetupService(
    settings,
    resources,
    logChannels,
    selfActions,
    {
      memberCounts: (g) => statistics.counts(g),
      publishTicketPanel: (g) => tickets.publishPanel(g),
      publishRules: (g) => rules.publish(g),
      setupVoice: async () => 'voice ready',
      setupModeration: async () => 'moderation ready',
    },
    logger,
  );
  const g = asDiscord<Guild>(guild);
  const member = (fake: FakeMember) => asDiscord<GuildMember>(fake);
  const text = (id: string) => guild.channels.cache.get(id) as FakeTextChannel;
  return { guild, g, repos, logger, selfActions, settings, resources, access, logChannels, dispatcher, tickets, rules, statistics, setup, member, text };
}

/** Registers staff roles the way /auto-setup would. */
export async function withStaffRoles(h: ReturnType<typeof createOceanHarness>) {
  const ar = h.guild.addRole({ name: 'A&R', position: 10 });
  const support = h.guild.addRole({ name: 'Support', position: 9 });
  const management = h.guild.addRole({ name: 'Management', position: 11 });
  await h.resources.set(h.guild.id, 'role:ar', 'ROLE', ar.id);
  await h.resources.set(h.guild.id, 'role:support', 'ROLE', support.id);
  await h.resources.set(h.guild.id, 'role:management', 'ROLE', management.id);
  const reviewer = h.guild.addMember({ name: 'Reviewer', roles: [ar] });
  const helper = h.guild.addMember({ name: 'Helper', roles: [support] });
  return { ar, support, management, reviewer, helper };
}
