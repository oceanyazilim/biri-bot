import { Events } from 'discord.js';
import { defineEvent } from '../types';

export const guildCreate = defineEvent({
  name: Events.GuildCreate,
  async execute(app, guild) {
    app.logger.info({ guildId: guild.id, name: guild.name }, 'Joined a new server');
    await app.repos.guilds.ensure(guild.id);
    await app.tempVoice.recoverGuild(guild);
  },
});

export const guildDelete = defineEvent({
  name: Events.GuildDelete,
  async execute(app, guild) {
    app.logger.info({ guildId: guild.id }, 'Removed from a server');
    app.tempVoice.forgetGuild(guild.id);
    app.guardConfig.invalidate(guild.id);
    app.trust.invalidate(guild.id);
    app.logChannels.invalidate(guild.id);
    app.settings.invalidate(guild.id);
    app.resources.invalidate(guild.id);
    app.statistics.forget(guild.id);
    await app.repos.guilds.markLeft(guild.id);
  },
});
