import {
  ChannelType,
  MessageFlags,
  OverwriteType,
  PermissionFlagsBits,
  type ChatInputCommandInteraction,
  type GuildMember,
  type NewsChannel,
  type SlashCommandOptionsOnlyBuilder,
  type TextChannel,
} from 'discord.js';
import { COLORS } from '../../config/constants';
import { isBotOwner } from '../../config/owners';
import type { App } from '../../core/App';
import { CASE_ACTION_LABELS } from '../../modules/cases/CaseService';
import { brandEmbed, errorEmbed, successEmbed } from '../../modules/logging/embeds';
import type { SlashCommand } from '../../types/command';
import { clip, discordTimestamp, formatDuration, parseDuration, userLabel, userMention } from '../../utils/format';
import { describeError } from '../../utils/discordErrors';
import { replyError } from '../../utils/interactions';
import { moderationCommandBuilder } from './shared';

const MAX_TIMEOUT_SEC = 28 * 24 * 60 * 60;

/**
 * Hierarchy rules shared by member actions: nobody may act on themselves, the
 * server owner, Ocean's operators, administrators (unless the moderator is the
 * owner) or members whose top role is not below both the moderator's and Ocean's.
 */
export function hierarchyProblem(moderator: GuildMember, target: GuildMember): string | null {
  const guild = moderator.guild;
  const me = guild.members.me;
  if (target.id === moderator.id) return 'You cannot moderate yourself.';
  if (target.id === guild.ownerId) return 'You cannot moderate the server owner.';
  if (isBotOwner(target.id)) return 'This member is protected from Ocean actions.';
  if (target.id === me?.id) return 'Ocean cannot moderate itself.';
  const isOwner = moderator.id === guild.ownerId;
  if (!isOwner && target.permissions.has(PermissionFlagsBits.Administrator)) return 'You cannot moderate a server administrator.';
  if (!isOwner && target.roles.highest.position >= moderator.roles.highest.position) return `${userMention(target.id)} has a role equal to or higher than yours.`;
  if (me && target.roles.highest.position >= me.roles.highest.position) return `${userMention(target.id)} has a role equal to or higher than Ocean's. Move the Ocean role higher.`;
  return null;
}

async function moduleEnabled(interaction: ChatInputCommandInteraction<'cached'>, app: App): Promise<boolean> {
  if (await app.settings.isEnabled(interaction.guildId, 'moderation')) return true;
  await replyError(interaction, 'The moderation module is disabled. Enable it with `/setup module`.');
  return false;
}

async function targetMember(interaction: ChatInputCommandInteraction<'cached'>): Promise<GuildMember | null> {
  const user = interaction.options.getUser('user', true);
  return interaction.options.getMember('user') ?? (await interaction.guild.members.fetch(user.id).catch(() => null));
}

/** Records the case, logs it to #moderation-logs and returns the "Case #N" line. */
async function finish(
  app: App,
  interaction: ChatInputCommandInteraction<'cached'>,
  input: { action: string; targetId: string; targetTag: string | null; reason: string | null; durationSec?: number | null; expiresAt?: Date | null; details?: string[] },
): Promise<string> {
  const recorded = await app.cases.record({ guildId: interaction.guildId, moderatorId: interaction.user.id, ...input });
  const lines = [
    `**Target:** ${input.action === 'CLEAR' || input.action === 'SLOWMODE' || input.action === 'LOCK' || input.action === 'UNLOCK' ? `<#${input.targetId}>` : userLabel(input.targetId, input.targetTag)}`,
    `**Moderator:** ${userLabel(interaction.user.id, interaction.user.tag)}`,
    `**Reason:** ${input.reason ?? 'Not specified'}`,
    ...(input.durationSec ? [`**Duration:** ${formatDuration(input.durationSec)}`] : []),
    ...(input.details ?? []),
    ...(recorded ? [`**Case:** #${recorded.caseNumber}`] : []),
  ];
  app.logDispatcher.enqueue(interaction.guildId, 'MODERATION', brandEmbed(COLORS.primary, 'Moderation').setTitle(CASE_ACTION_LABELS[input.action] ?? input.action).setDescription(lines.join('\n')));
  return recorded ? `\n**Case:** #${recorded.caseNumber}` : '';
}

async function notify(app: App, member: GuildMember, text: string): Promise<void> {
  if (member.user.bot || !(await app.settings.get(member.guild.id)).moderation.dmOnAction) return;
  await member.send(text).catch(() => undefined);
}

const reasonOption = (builder: Pick<SlashCommandOptionsOnlyBuilder, 'addStringOption'>) =>
  builder.addStringOption((o) => o.setName('reason').setDescription('Reason').setMaxLength(400));

export const timeoutCommand: SlashCommand = {
  category: 'moderation',
  audience: 'moderator',
  data: reasonOption(
    moderationCommandBuilder('timeout', 'Temporarily prevent a member from chatting', PermissionFlagsBits.ModerateMembers)
      .addUserOption((o) => o.setName('user').setDescription('Member').setRequired(true))
      .addStringOption((o) => o.setName('duration').setDescription('e.g. 10m, 1h, 1d (max 28d)').setRequired(true).setMaxLength(20)),
  ),
  async execute(interaction, app) {
    if (!(await moduleEnabled(interaction, app))) return;
    if (!interaction.member.permissions.has(PermissionFlagsBits.ModerateMembers)) return replyError(interaction, 'You need the **Timeout Members** permission.', 'Access Denied');
    const target = await targetMember(interaction);
    if (!target) return replyError(interaction, 'That member is not in this server.');
    const problem = hierarchyProblem(interaction.member, target);
    if (problem) return replyError(interaction, problem);
    const seconds = parseDuration(interaction.options.getString('duration', true));
    if (!seconds || seconds < 5 || seconds > MAX_TIMEOUT_SEC) return replyError(interaction, 'Use a duration between 5 seconds and 28 days, e.g. `10m`, `2h`, `1d`.');
    const reason = interaction.options.getString('reason');
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      await target.timeout(seconds * 1000, clip(`${interaction.user.tag}: ${reason ?? 'No reason given'}`, 512));
    } catch (error) {
      await interaction.editReply({ embeds: [errorEmbed(`The timeout could not be applied: ${describeError(error)}`)] });
      return;
    }
    const expiresAt = new Date(Date.now() + seconds * 1000);
    await notify(app, target, `You have been timed out in **${interaction.guild.name}** for ${formatDuration(seconds)}.\nReason: ${reason ?? 'Not specified'}`);
    const caseLine = await finish(app, interaction, { action: 'TIMEOUT', targetId: target.id, targetTag: target.user.tag, reason, durationSec: seconds, expiresAt });
    await interaction.editReply({ embeds: [successEmbed(`${userMention(target.id)} is timed out until ${discordTimestamp(expiresAt)}.${caseLine}`, 'Member Timed Out')], allowedMentions: { parse: [] } });
  },
};

export const untimeoutCommand: SlashCommand = {
  category: 'moderation',
  audience: 'moderator',
  data: reasonOption(
    moderationCommandBuilder('untimeout', "Remove a member's timeout", PermissionFlagsBits.ModerateMembers).addUserOption((o) => o.setName('user').setDescription('Member').setRequired(true)),
  ),
  async execute(interaction, app) {
    if (!(await moduleEnabled(interaction, app))) return;
    if (!interaction.member.permissions.has(PermissionFlagsBits.ModerateMembers)) return replyError(interaction, 'You need the **Timeout Members** permission.', 'Access Denied');
    const target = await targetMember(interaction);
    if (!target) return replyError(interaction, 'That member is not in this server.');
    if (!target.isCommunicationDisabled()) return replyError(interaction, `${userMention(target.id)} is not timed out.`);
    const problem = hierarchyProblem(interaction.member, target);
    if (problem) return replyError(interaction, problem);
    const reason = interaction.options.getString('reason');
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      await target.timeout(null, clip(`${interaction.user.tag}: ${reason ?? 'No reason given'}`, 512));
    } catch (error) {
      await interaction.editReply({ embeds: [errorEmbed(`The timeout could not be removed: ${describeError(error)}`)] });
      return;
    }
    const caseLine = await finish(app, interaction, { action: 'UNTIMEOUT', targetId: target.id, targetTag: target.user.tag, reason });
    await interaction.editReply({ embeds: [successEmbed(`The timeout on ${userMention(target.id)} was removed.${caseLine}`, 'Timeout Removed')], allowedMentions: { parse: [] } });
  },
};

export const warnCommand: SlashCommand = {
  category: 'moderation',
  audience: 'moderator',
  data: moderationCommandBuilder('warn', 'Warn a member', PermissionFlagsBits.ModerateMembers)
    .addUserOption((o) => o.setName('user').setDescription('Member').setRequired(true))
    .addStringOption((o) => o.setName('reason').setDescription('Reason').setRequired(true).setMaxLength(400)),
  async execute(interaction, app) {
    if (!(await moduleEnabled(interaction, app))) return;
    if (!(await app.access.isModerator(interaction.member))) return replyError(interaction, 'Only moderators can warn members.', 'Access Denied');
    const target = await targetMember(interaction);
    if (!target) return replyError(interaction, 'That member is not in this server.');
    if (target.user.bot) return replyError(interaction, 'Bots cannot be warned.');
    const problem = hierarchyProblem(interaction.member, target);
    if (problem) return replyError(interaction, problem);
    const reason = interaction.options.getString('reason', true);
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    await notify(app, target, `You have received a warning in **${interaction.guild.name}**.\nReason: ${reason}`);
    const caseLine = await finish(app, interaction, { action: 'WARN', targetId: target.id, targetTag: target.user.tag, reason });
    const count = (await app.cases.warnings(interaction.guildId, target.id)).length;
    await interaction.editReply({ embeds: [successEmbed(`${userMention(target.id)} was warned. Active warnings: **${count}**.${caseLine}`, 'Member Warned')], allowedMentions: { parse: [] } });
  },
};

export const warningsCommand: SlashCommand = {
  category: 'moderation',
  audience: 'moderator',
  data: moderationCommandBuilder('warnings', "View or clear a member's warnings", PermissionFlagsBits.ModerateMembers)
    .addUserOption((o) => o.setName('user').setDescription('Member').setRequired(true))
    .addIntegerOption((o) => o.setName('clear-case').setDescription('Case number of a warning to clear').setMinValue(1)),
  async execute(interaction, app) {
    if (!(await app.access.isModerator(interaction.member))) return replyError(interaction, 'Only moderators can view warnings.', 'Access Denied');
    const user = interaction.options.getUser('user', true);
    const clearCase = interaction.options.getInteger('clear-case');
    if (clearCase) {
      const found = await app.cases.get(interaction.guildId, clearCase);
      if (!found || found.action !== 'WARN' || found.targetId !== user.id) return replyError(interaction, `Case #${clearCase} is not a warning for ${userMention(user.id)}.`);
      if (!(await app.cases.clearWarning(interaction.guildId, clearCase))) return replyError(interaction, `Warning #${clearCase} is already cleared.`);
      app.logDispatcher.enqueue(interaction.guildId, 'MODERATION', brandEmbed(COLORS.primary, 'Moderation').setTitle('Warning Cleared').setDescription(`**Case:** #${clearCase}\n**Member:** ${userLabel(user.id, user.tag)}\n**By:** ${userMention(interaction.user.id)}`));
      await interaction.reply({ embeds: [successEmbed(`Warning #${clearCase} for ${userMention(user.id)} was cleared.`, 'Warning Cleared')], flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
      return;
    }
    const [warnings, history] = await Promise.all([app.cases.warnings(interaction.guildId, user.id), app.cases.history(interaction.guildId, user.id, 10)]);
    const embed = brandEmbed()
      .setTitle(`Warnings — ${user.tag}`)
      .setThumbnail(user.displayAvatarURL())
      .addFields(
        {
          name: `Active warnings (${warnings.length})`,
          value: clip(warnings.map((w) => `**#${w.caseNumber}** ${discordTimestamp(w.createdAt, 'R')} by ${userMention(w.moderatorId)}: ${w.reason ?? '—'}`).join('\n') || 'None', 1024),
        },
        {
          name: 'Recent cases',
          value: clip(history.map((c) => `**#${c.caseNumber}** ${CASE_ACTION_LABELS[c.action] ?? c.action} · ${discordTimestamp(c.createdAt, 'R')}${c.active ? '' : ' (cleared)'}`).join('\n') || 'None', 1024),
        },
      );
    await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  },
};

type TextLike = TextChannel | NewsChannel;
const textChannel = (interaction: ChatInputCommandInteraction<'cached'>): TextLike | null => {
  const picked = interaction.options.getChannel('channel') ?? interaction.channel;
  return picked && (picked.type === ChannelType.GuildText || picked.type === ChannelType.GuildAnnouncement) ? (picked as TextLike) : null;
};

export const clearCommand: SlashCommand = {
  category: 'moderation',
  audience: 'moderator',
  data: moderationCommandBuilder('clear', 'Delete recent messages in this channel', PermissionFlagsBits.ManageMessages)
    .addIntegerOption((o) => o.setName('amount').setDescription('Number of messages (1-100)').setRequired(true).setMinValue(1).setMaxValue(100))
    .addUserOption((o) => o.setName('user').setDescription('Only delete messages from this member')),
  async execute(interaction, app) {
    if (!(await moduleEnabled(interaction, app))) return;
    const channel = textChannel(interaction);
    if (!channel) return replyError(interaction, 'Messages can only be cleared in text channels.');
    if (!channel.permissionsFor(interaction.member).has(PermissionFlagsBits.ManageMessages)) return replyError(interaction, 'You need the **Manage Messages** permission in this channel.', 'Access Denied');
    if (!channel.permissionsFor(interaction.guild.members.me!).has(PermissionFlagsBits.ManageMessages)) return replyError(interaction, 'Ocean needs the **Manage Messages** permission in this channel.');
    const amount = interaction.options.getInteger('amount', true);
    const user = interaction.options.getUser('user');
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const fetched = await channel.messages.fetch({ limit: 100 });
    const selected = [...fetched.values()].filter((message) => !message.pinned && (!user || message.author.id === user.id)).slice(0, amount);
    // Discord only bulk-deletes messages younger than 14 days.
    const deleted = await channel.bulkDelete(selected, true).catch(() => null);
    const count = deleted?.size ?? 0;
    const caseLine = await finish(app, interaction, {
      action: 'CLEAR',
      targetId: channel.id,
      targetTag: `#${channel.name}`,
      reason: null,
      details: [`**Messages deleted:** ${count}${user ? ` from ${userMention(user.id)}` : ''}`],
    });
    const skipped = selected.length - count;
    await interaction.editReply({
      embeds: [successEmbed(`Deleted **${count}** message${count === 1 ? '' : 's'}.${skipped > 0 ? ` ${skipped} older than 14 days could not be bulk deleted.` : ''}${caseLine}`, 'Messages Cleared')],
    });
  },
};

export const slowmodeCommand: SlashCommand = {
  category: 'moderation',
  audience: 'moderator',
  data: moderationCommandBuilder('slowmode', 'Set the slowmode of a channel', PermissionFlagsBits.ManageChannels)
    .addIntegerOption((o) => o.setName('seconds').setDescription('Seconds between messages (0 = off, max 21600)').setRequired(true).setMinValue(0).setMaxValue(21_600))
    .addChannelOption((o) => o.setName('channel').setDescription('Channel (defaults to this one)').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)),
  async execute(interaction, app) {
    if (!(await moduleEnabled(interaction, app))) return;
    const channel = textChannel(interaction);
    if (!channel) return replyError(interaction, 'Slowmode can only be set on text channels.');
    if (!channel.permissionsFor(interaction.member).has(PermissionFlagsBits.ManageChannels)) return replyError(interaction, 'You need the **Manage Channels** permission in that channel.', 'Access Denied');
    const seconds = interaction.options.getInteger('seconds', true);
    try {
      app.selfActions.register(interaction.guildId, 'CHANNEL_UPDATE', channel.id);
      await channel.setRateLimitPerUser(seconds, `Ocean: ${interaction.user.tag}`);
    } catch (error) {
      return replyError(interaction, `Slowmode could not be changed: ${describeError(error)}`);
    }
    const caseLine = await finish(app, interaction, { action: 'SLOWMODE', targetId: channel.id, targetTag: `#${channel.name}`, reason: null, details: [`**Slowmode:** ${seconds ? formatDuration(seconds) : 'off'}`] });
    await interaction.reply({ embeds: [successEmbed(`Slowmode in <#${channel.id}> is now ${seconds ? formatDuration(seconds) : 'off'}.${caseLine}`, 'Slowmode Updated')], flags: MessageFlags.Ephemeral });
  },
};

function lockCommand(lock: boolean): SlashCommand {
  return {
    category: 'moderation',
    audience: 'moderator',
    data: reasonOption(
      moderationCommandBuilder(lock ? 'lock' : 'unlock', lock ? 'Prevent members from sending messages in a channel' : 'Allow members to send messages again', PermissionFlagsBits.ManageChannels).addChannelOption((o) =>
        o.setName('channel').setDescription('Channel (defaults to this one)').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement),
      ),
    ),
    async execute(interaction, app) {
      if (!(await moduleEnabled(interaction, app))) return;
      const channel = textChannel(interaction);
      if (!channel) return replyError(interaction, 'Only text channels can be locked.');
      if (!channel.permissionsFor(interaction.member).has(PermissionFlagsBits.ManageChannels)) return replyError(interaction, 'You need the **Manage Channels** permission in that channel.', 'Access Denied');
      const reason = interaction.options.getString('reason');
      const everyone = interaction.guild.roles.everyone;
      try {
        app.selfActions.register(interaction.guildId, 'OVERWRITE_UPDATE', channel.id);
        await channel.permissionOverwrites.edit(
          everyone,
          { SendMessages: lock ? false : null, SendMessagesInThreads: lock ? false : null, CreatePublicThreads: lock ? false : null },
          { reason: clip(`Ocean: ${interaction.user.tag}: ${reason ?? 'No reason given'}`, 512), type: OverwriteType.Role },
        );
      } catch (error) {
        return replyError(interaction, `The channel could not be ${lock ? 'locked' : 'unlocked'}: ${describeError(error)}`);
      }
      const caseLine = await finish(app, interaction, { action: lock ? 'LOCK' : 'UNLOCK', targetId: channel.id, targetTag: `#${channel.name}`, reason });
      await interaction.reply({ embeds: [successEmbed(`<#${channel.id}> is now ${lock ? 'locked' : 'unlocked'}.${caseLine}`, lock ? 'Channel Locked' : 'Channel Unlocked')], flags: MessageFlags.Ephemeral });
      await channel
        .send({ embeds: [brandEmbed().setDescription(lock ? `This channel has been locked by staff.${reason ? `\n**Reason:** ${clip(reason, 400)}` : ''}` : 'This channel has been unlocked.')], allowedMentions: { parse: [] } })
        .catch(() => undefined);
    },
  };
}

export const channelLockCommand = lockCommand(true);
export const channelUnlockCommand = lockCommand(false);
