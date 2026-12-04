import { ActivityType, Events, type Guild } from 'discord.js';
import { COLORS } from '../../config/constants';
import type { App } from '../../core/App';
import { brandEmbed } from '../../modules/logging/embeds';
import { syncPanelIcons } from '../../ui/emojis';
import { defineEvent } from '../types';

/** Validates stored resources and reports anything that disappeared while Ocean was offline. */
async function reportInconsistencies(app: App, guild: Guild): Promise<void> {
  const tracked = await app.resources.list(guild.id);
  if (tracked.length === 0) return;
  const { missing } = await app.setup.status(guild);
  if (missing.length === 0) return;
  app.logDispatcher.enqueue(
    guild.id,
    'SYSTEM',
    brandEmbed(COLORS.warning, 'System')
      .setTitle('Missing Resources Detected')
      .setDescription(`These Ocean resources no longer exist:\n${missing.slice(0, 30).map((name) => `• ${name}`).join('\n')}\n\nRun \`/setup repair\` to recreate them.`),
  );
}

/**
 * Startup recovery: configuration, temporary voice channels, tickets, giveaways,
 * statistics and resource validation for every guild. Persistent panels keep
 * working because all custom ids are stable and routed centrally.
 */
export default defineEvent({
  name: Events.ClientReady,
  once: true,
  async execute(app, client) {
    app.logger.info(
      {
        user: client.user.tag,
        guilds: client.guilds.cache.size,
        prefixCommands: app.env.ENABLE_PREFIX_COMMANDS ? app.env.PREFIX : false,
        messageContent: app.env.ENABLE_MESSAGE_CONTENT,
        membersIntent: app.env.ENABLE_GUILD_MEMBERS_INTENT,
      },
      'Ocean is ready',
    );
    client.user.setPresence({ activities: [{ name: 'Independent Music. Global Community.', type: ActivityType.Watching }] });

    // Before recovery, which refreshes the panels with the uploaded icons.
    await syncPanelIcons(client, app.logger);

    const totals = { rooms: 0, removedRooms: 0, tickets: 0, repairedTickets: 0 };
    for (const guild of client.guilds.cache.values()) {
      try {
        await app.repos.guilds.ensure(guild.id);
        await app.settings.get(guild.id);
        const voice = await app.tempVoice.recoverGuild(guild);
        totals.rooms += voice.restored;
        totals.removedRooms += voice.removed;
        const tickets = await app.tickets.reconcile(guild);
        totals.tickets += tickets.active;
        totals.repairedTickets += tickets.repaired;
        await app.guardConfig.get(guild.id);
        await app.trust.preload(guild.id);
        if (app.env.ENABLE_MEDIA_CLEANUP) await app.mediaCleanup.sweepGuild(guild);
        app.statistics.schedule(guild, 5_000);
        await reportInconsistencies(app, guild);
      } catch (error) {
        app.logger.error({ err: error, guildId: guild.id }, 'Server state could not be recovered');
      }
    }
    const giveaways = await app.giveaways.restore().catch((error: unknown) => {
      app.logger.error({ err: error }, 'Giveaways could not be restored');
      return 0;
    });
    app.logger.info({ ...totals, giveaways }, 'State recovered');
  },
});
