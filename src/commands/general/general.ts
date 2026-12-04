import { InteractionContextType, MessageFlags, SlashCommandBuilder } from 'discord.js';
import { BOT_NAME, BOT_TAGLINE, BOT_VERSION } from '../../config/constants';
import { brandEmbed, brandLogo } from '../../modules/logging/embeds';
import type { SlashCommand } from '../../types/command';
import { formatDuration } from '../../utils/format';

const builder = (name: string, description: string) => new SlashCommandBuilder().setName(name).setDescription(description).setContexts(InteractionContextType.Guild);

export const pingCommand: SlashCommand = {
  category: 'general',
  data: builder('ping', "Check Ocean's response time"),
  async execute(interaction) {
    const started = Date.now();
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const roundTrip = Date.now() - started;
    const gateway = Math.round(interaction.client.ws.ping);
    await interaction.editReply({ embeds: [brandEmbed().setTitle('Pong').setDescription(`Gateway: **${gateway >= 0 ? `${gateway} ms` : 'measuring…'}**\nResponse: **${roundTrip} ms**`)] });
  },
};

export const aboutCommand: SlashCommand = {
  category: 'general',
  data: builder('about', 'About Ocean'),
  async execute(interaction) {
    const embed = brandEmbed()
      .setTitle(BOT_NAME)
      .setDescription(`${BOT_TAGLINE}\n\nOne bot for complete record label server management.`)
      .addFields(
        { name: 'Version', value: BOT_VERSION, inline: true },
        {
          name: 'Features',
          value: [
            'Native demo submission tickets with HTML transcripts',
            'A&R demo review workflow',
            'Automatic server setup and repair',
            'Temporary voice channels',
            'Moderation with case history',
            'Auto Guard anti-nuke and message protection',
            'Welcome, rules, live statistics and boost messages',
            'Announcements, playlists and giveaways',
          ]
            .map((line) => `• ${line}`)
            .join('\n'),
        },
      );
    const logo = brandLogo();
    if (logo) embed.setThumbnail(logo);
    await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
  },
};

export const statusCommand: SlashCommand = {
  category: 'general',
  data: builder('status', "Show Ocean's runtime status"),
  async execute(interaction, app) {
    const snapshot = await app.health.snapshot();
    const counters = snapshot.counters;
    const embed = brandEmbed()
      .setTitle('Ocean Status')
      .addFields(
        { name: 'Database', value: snapshot.database ? 'Connected' : 'Unavailable', inline: true },
        { name: 'Gateway', value: `${Math.round(interaction.client.ws.ping)} ms`, inline: true },
        { name: 'Uptime', value: formatDuration(Math.floor(process.uptime())), inline: true },
        { name: 'Servers', value: String(interaction.client.guilds.cache.size), inline: true },
        { name: 'Temporary voice channels', value: String(app.tempVoice.activeRoomCount()), inline: true },
        { name: 'Commands handled', value: String(counters.commands ?? 0), inline: true },
        { name: 'Version', value: BOT_VERSION, inline: true },
      );
    await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
  },
};
