import { randomUUID } from 'node:crypto';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  InteractionContextType,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type EmbedBuilder,
  type MessageMentionOptions,
} from 'discord.js';
import { COLORS } from '../../config/constants';
import { brandEmbed, parseHexColor } from '../../modules/logging/embeds';
import { validateHttpsUrl } from '../../modules/tickets/links';
import { customId, type ComponentHandler, type SlashCommand } from '../../types/command';
import { BoundedTtlMap } from '../../utils/collections';
import { replyError } from '../../utils/interactions';

interface Draft {
  guildId: string;
  authorId: string;
  channelId: string;
  embed: EmbedBuilder;
  mention: 'none' | 'everyone' | 'here' | 'role';
  roleId: string | null;
}

/** Previews live 15 minutes; the published announcement itself is permanent. */
const drafts = new BoundedTtlMap<string, Draft>(500, 15 * 60 * 1000);

function mentionPayload(draft: Draft): { content?: string; allowedMentions: MessageMentionOptions } {
  switch (draft.mention) {
    case 'everyone':
      return { content: '@everyone', allowedMentions: { parse: ['everyone'] } };
    case 'here':
      return { content: '@here', allowedMentions: { parse: ['everyone'] } };
    case 'role':
      return draft.roleId ? { content: `<@&${draft.roleId}>`, allowedMentions: { roles: [draft.roleId] } } : { allowedMentions: { parse: [] } };
    default:
      return { allowedMentions: { parse: [] } };
  }
}

const command: SlashCommand = {
  category: 'admin',
  audience: 'admin',
  data: new SlashCommandBuilder()
    .setName('announcement')
    .setDescription('Publish announcements')
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((s) =>
      s
        .setName('create')
        .setDescription('Create an announcement with a private preview')
        .addStringOption((o) => o.setName('title').setDescription('Title').setRequired(true).setMaxLength(256))
        .addStringOption((o) => o.setName('description').setDescription('Text (use \\n for new lines)').setRequired(true).setMaxLength(4000))
        .addChannelOption((o) => o.setName('channel').setDescription('Target channel (defaults to #announcements)').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
        .addStringOption((o) => o.setName('image').setDescription('Optional image URL (HTTPS)').setMaxLength(500))
        .addStringOption((o) => o.setName('url').setDescription('Optional link (HTTPS)').setMaxLength(500))
        .addStringOption((o) => o.setName('footer').setDescription('Optional footer').setMaxLength(2048))
        .addStringOption((o) => o.setName('color').setDescription('Optional accent colour, e.g. #FFFFFF').setMaxLength(7))
        .addStringOption((o) =>
          o
            .setName('mention')
            .setDescription('Who to notify (nobody by default)')
            .addChoices({ name: 'Nobody', value: 'none' }, { name: '@everyone', value: 'everyone' }, { name: '@here', value: 'here' }, { name: 'A role', value: 'role' }),
        )
        .addRoleOption((o) => o.setName('role').setDescription('Role to mention when "A role" is selected')),
    ),
  async execute(interaction, app) {
    if (!(await app.access.isManagement(interaction.member))) return replyError(interaction, 'Only Management and administrators can publish announcements.', 'Access Denied');
    const options = interaction.options;
    const channelId = options.getChannel('channel')?.id ?? (await app.resources.id(interaction.guildId, 'channel:announcements'));
    if (!channelId) return replyError(interaction, 'Choose a channel; no announcement channel is configured.');
    const image = options.getString('image');
    const url = options.getString('url');
    if (image && !validateHttpsUrl(image)) return replyError(interaction, 'The image must be an HTTPS URL.');
    if (url && !validateHttpsUrl(url)) return replyError(interaction, 'The link must be an HTTPS URL.');
    const color = options.getString('color');
    if (color && parseHexColor(color) === null) return replyError(interaction, 'Use a hex colour such as #FFFFFF.');
    const mention = (options.getString('mention') ?? 'none') as Draft['mention'];
    const role = options.getRole('role');
    if (mention === 'role' && !role) return replyError(interaction, 'Select the role to mention.');
    // Mass mentions need the member's own Mention Everyone permission in the target channel.
    if (mention === 'everyone' || mention === 'here' || (role && !role.mentionable)) {
      const target = interaction.guild.channels.cache.get(channelId);
      if (!target || !target.permissionsFor(interaction.member).has(PermissionFlagsBits.MentionEveryone)) {
        return replyError(interaction, 'You need the **Mention @everyone, @here and All Roles** permission in that channel to use this mention.', 'Access Denied');
      }
    }

    const embed = brandEmbed(parseHexColor(color) ?? COLORS.primary)
      .setTitle(options.getString('title', true))
      .setDescription(options.getString('description', true).replace(/\\n/g, '\n'))
      .setFooter({ text: options.getString('footer') ?? 'Ocean' });
    if (image) embed.setImage(image);
    if (url) embed.setURL(url);
    const id = randomUUID().slice(0, 18);
    drafts.set(id, { guildId: interaction.guildId, authorId: interaction.user.id, channelId, embed, mention, roleId: role?.id ?? null });
    const notice =
      mention === 'none' ? 'Nobody will be notified.' : `**This will notify ${mention === 'role' ? `<@&${role?.id}>` : `@${mention}`}.** Confirm only if this is intended.`;
    await interaction.reply({
      content: `Preview for <#${channelId}>. ${notice}`,
      embeds: [embed],
      components: [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder().setCustomId(customId('announce', 'publish', id)).setLabel('Publish').setStyle(mention === 'none' ? ButtonStyle.Primary : ButtonStyle.Danger),
          new ButtonBuilder().setCustomId(customId('announce', 'cancel', id)).setLabel('Cancel').setStyle(ButtonStyle.Secondary),
        ),
      ],
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  },
};

export const announcementHandler: ComponentHandler = {
  prefix: 'announce',
  async handle(interaction, app, [action, id]) {
    if (!interaction.isButton() || !id) return;
    const draft = drafts.get(id);
    if (!draft || draft.guildId !== interaction.guildId) return interaction.update({ content: 'This preview has expired. Run the command again.', embeds: [], components: [] }).then(() => undefined);
    if (draft.authorId !== interaction.user.id) return replyError(interaction, 'Only the author of this preview can publish it.');
    if (action === 'cancel') {
      drafts.delete(id);
      await interaction.update({ content: 'Announcement cancelled.', embeds: [], components: [] });
      return;
    }
    if (!(await app.access.isManagement(interaction.member))) return replyError(interaction, 'Only Management and administrators can publish announcements.', 'Access Denied');
    const channel = interaction.guild.channels.cache.get(draft.channelId);
    if (!channel || (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildAnnouncement)) return replyError(interaction, 'The target channel no longer exists.');
    drafts.delete(id);
    try {
      const message = await channel.send({ embeds: [draft.embed], ...mentionPayload(draft) });
      await interaction.update({ content: `Published in <#${channel.id}>: ${message.url}`, embeds: [], components: [] });
    } catch (error) {
      await interaction.update({ content: `The announcement could not be published: ${error instanceof Error ? error.message : String(error)}`, embeds: [], components: [] });
    }
  },
};

export default command;
