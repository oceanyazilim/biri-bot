import { ChannelType, InteractionContextType, MessageFlags, SlashCommandBuilder, type GuildBasedChannel } from 'discord.js';
import { brandEmbed } from '../../modules/logging/embeds';
import { permissionNames } from '../../modules/logging/permissionNames';
import type { SlashCommand } from '../../types/command';
import { clip, discordTimestamp, yesNo } from '../../utils/format';
import { replyError } from '../../utils/interactions';

const builder = (name: string, description: string) => new SlashCommandBuilder().setName(name).setDescription(description).setContexts(InteractionContextType.Guild);

const CHANNEL_TYPES: Partial<Record<ChannelType, string>> = {
  [ChannelType.GuildText]: 'Text',
  [ChannelType.GuildVoice]: 'Voice',
  [ChannelType.GuildCategory]: 'Category',
  [ChannelType.GuildAnnouncement]: 'Announcement',
  [ChannelType.GuildStageVoice]: 'Stage',
  [ChannelType.GuildForum]: 'Forum',
  [ChannelType.GuildMedia]: 'Media',
  [ChannelType.PublicThread]: 'Thread',
  [ChannelType.PrivateThread]: 'Private thread',
};

export const userInfoCommand: SlashCommand = {
  category: 'moderation',
  data: builder('userinfo', 'Show information about a member').addUserOption((o) => o.setName('user').setDescription('Member (defaults to you)')),
  async execute(interaction) {
    const user = interaction.options.getUser('user') ?? interaction.user;
    const member = interaction.options.getMember('user') ?? (user.id === interaction.user.id ? interaction.member : await interaction.guild.members.fetch(user.id).catch(() => null));
    const embed = brandEmbed()
      .setTitle(user.tag)
      .setThumbnail(user.displayAvatarURL({ size: 256 }))
      .addFields(
        { name: 'User', value: `<@${user.id}> (\`${user.id}\`)`, inline: true },
        { name: 'Bot', value: yesNo(user.bot), inline: true },
        { name: 'Account created', value: discordTimestamp(user.createdAt, 'R'), inline: true },
      );
    if (member) {
      const roles = member.roles.cache.filter((role) => role.id !== interaction.guildId).sort((a, b) => b.position - a.position);
      embed.addFields(
        { name: 'Joined server', value: member.joinedAt ? discordTimestamp(member.joinedAt, 'R') : 'Unknown', inline: true },
        { name: 'Nickname', value: member.nickname ?? '—', inline: true },
        { name: 'Timed out', value: member.isCommunicationDisabled() ? `Until ${discordTimestamp(member.communicationDisabledUntil)}` : 'No', inline: true },
        { name: `Roles (${roles.size})`, value: clip(roles.map((role) => `<@&${role.id}>`).join(' ') || 'None', 1024) },
      );
    } else embed.setDescription('This user is not a member of the server.');
    await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  },
};

export const serverInfoCommand: SlashCommand = {
  category: 'moderation',
  data: builder('serverinfo', 'Show information about this server'),
  async execute(interaction) {
    const guild = interaction.guild;
    const channels = guild.channels.cache;
    const embed = brandEmbed()
      .setTitle(guild.name)
      .addFields(
        { name: 'Owner', value: `<@${guild.ownerId}>`, inline: true },
        { name: 'Created', value: discordTimestamp(guild.createdAt, 'R'), inline: true },
        { name: 'Members', value: String(guild.memberCount), inline: true },
        { name: 'Channels', value: `${channels.filter((c) => c.type === ChannelType.GuildText).size} text · ${channels.filter((c) => c.isVoiceBased()).size} voice · ${channels.filter((c) => c.type === ChannelType.GuildCategory).size} categories`, inline: true },
        { name: 'Roles', value: String(guild.roles.cache.size - 1), inline: true },
        { name: 'Boosts', value: `${guild.premiumSubscriptionCount ?? 0} (tier ${guild.premiumTier})`, inline: true },
        { name: 'Server ID', value: `\`${guild.id}\``, inline: true },
      );
    const icon = guild.iconURL({ size: 256 });
    if (icon) embed.setThumbnail(icon);
    await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  },
};

export const roleInfoCommand: SlashCommand = {
  category: 'moderation',
  data: builder('roleinfo', 'Show information about a role').addRoleOption((o) => o.setName('role').setDescription('Role').setRequired(true)),
  async execute(interaction) {
    const role = interaction.options.getRole('role', true);
    const permissions = permissionNames(role.permissions.bitfield);
    const embed = brandEmbed()
      .setTitle(`Role — ${role.name}`)
      .addFields(
        { name: 'Role', value: `<@&${role.id}> (\`${role.id}\`)`, inline: true },
        { name: 'Members', value: String(role.members.size), inline: true },
        { name: 'Position', value: String(role.position), inline: true },
        { name: 'Colour', value: role.hexColor, inline: true },
        { name: 'Displayed separately', value: yesNo(role.hoist), inline: true },
        { name: 'Mentionable', value: yesNo(role.mentionable), inline: true },
        { name: 'Managed by an integration', value: yesNo(role.managed), inline: true },
        { name: 'Created', value: discordTimestamp(role.createdAt, 'R'), inline: true },
        { name: 'Permissions', value: clip(permissions.join(', ') || 'None', 1024) },
      );
    await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  },
};

export const channelInfoCommand: SlashCommand = {
  category: 'moderation',
  data: builder('channelinfo', 'Show information about a channel').addChannelOption((o) => o.setName('channel').setDescription('Channel (defaults to this one)')),
  async execute(interaction) {
    const channel = (interaction.options.getChannel('channel') ?? interaction.channel) as GuildBasedChannel | null;
    if (!channel) return replyError(interaction, 'Channel not found.');
    const embed = brandEmbed()
      .setTitle(`Channel — ${channel.name}`)
      .addFields(
        { name: 'Channel', value: `<#${channel.id}> (\`${channel.id}\`)`, inline: true },
        { name: 'Type', value: CHANNEL_TYPES[channel.type] ?? 'Other', inline: true },
        { name: 'Category', value: channel.parent ? channel.parent.name : '—', inline: true },
        { name: 'Created', value: discordTimestamp(channel.createdAt ?? new Date(), 'R'), inline: true },
      );
    if ('topic' in channel && channel.topic) embed.addFields({ name: 'Topic', value: clip(channel.topic, 1024) });
    if ('rateLimitPerUser' in channel && channel.rateLimitPerUser) embed.addFields({ name: 'Slowmode', value: `${channel.rateLimitPerUser}s`, inline: true });
    if ('userLimit' in channel && channel.isVoiceBased()) embed.addFields({ name: 'User limit', value: channel.userLimit ? String(channel.userLimit) : 'Unlimited', inline: true });
    if ('nsfw' in channel) embed.addFields({ name: 'Age-restricted', value: yesNo(Boolean(channel.nsfw)), inline: true });
    await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  },
};
