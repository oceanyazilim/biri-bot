import { ChannelType, InteractionContextType, MessageFlags, SlashCommandBuilder } from 'discord.js';
import { brandEmbed } from '../../modules/logging/embeds';
import { SUPPORTED_PLAYLIST_PLATFORMS } from '../../modules/playlists/PlaylistService';
import type { SlashCommand } from '../../types/command';
import { clip } from '../../utils/format';
import { replyError, replyResult } from '../../utils/interactions';

const command: SlashCommand = {
  category: 'playlists',
  data: new SlashCommandBuilder()
    .setName('playlist')
    .setDescription('Official playlists')
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((s) =>
      s
        .setName('add')
        .setDescription('Add a playlist and post it in #playlists')
        .addStringOption((o) => o.setName('url').setDescription(`Link (${SUPPORTED_PLAYLIST_PLATFORMS.slice(0, 5).join(', ')} …)`).setRequired(true).setMaxLength(500))
        .addStringOption((o) => o.setName('title').setDescription('Playlist title').setRequired(true).setMaxLength(200))
        .addStringOption((o) => o.setName('description').setDescription('Short description').setMaxLength(1000)),
    )
    .addSubcommand((s) =>
      s
        .setName('remove')
        .setDescription('Remove a playlist')
        .addStringOption((o) => o.setName('playlist').setDescription('Playlist').setRequired(true).setAutocomplete(true)),
    )
    .addSubcommand((s) => s.setName('list').setDescription('List all playlists'))
    .addSubcommand((s) =>
      s
        .setName('panel')
        .setDescription('Publish or update the playlist overview')
        .addChannelOption((o) => o.setName('channel').setDescription('Channel (defaults to #playlists)').addChannelTypes(ChannelType.GuildText)),
    ),
  async execute(interaction, app) {
    const sub = interaction.options.getSubcommand();
    if (sub === 'list') {
      await interaction.reply({ embeds: [await app.playlists.panel(interaction.guild)], flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
      return;
    }
    if (!(await app.access.isManagement(interaction.member))) return replyError(interaction, 'Only Management and administrators can manage playlists.', 'Access Denied');
    if (!(await app.settings.isEnabled(interaction.guildId, 'playlists'))) return replyError(interaction, 'The playlist module is disabled. Enable it with `/setup module`.');
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    if (sub === 'add') {
      return replyResult(
        interaction,
        await app.playlists.add(interaction.guild, interaction.user.id, {
          url: interaction.options.getString('url', true),
          title: interaction.options.getString('title', true),
          description: interaction.options.getString('description'),
        }),
      );
    }
    if (sub === 'remove') return replyResult(interaction, await app.playlists.remove(interaction.guild, interaction.options.getString('playlist', true)));
    try {
      const message = await app.playlists.publishPanel(interaction.guild, interaction.options.getChannel('channel')?.id);
      await interaction.editReply({ embeds: [brandEmbed().setTitle('Playlist Panel').setDescription(message)] });
    } catch (error) {
      await replyResult(interaction, { ok: false, message: clip(error instanceof Error ? error.message : String(error), 500) });
    }
  },
  async autocomplete(interaction, app) {
    const query = interaction.options.getFocused().toLowerCase();
    const playlists = await app.playlists.list(interaction.guildId);
    await interaction.respond(
      playlists
        .filter((p) => !query || p.title.toLowerCase().includes(query))
        .slice(0, 25)
        .map((p) => ({ name: `${p.title} (${p.platform})`.slice(0, 100), value: p.id })),
    );
  },
};

export default command;
