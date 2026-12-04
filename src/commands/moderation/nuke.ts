import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  ComponentType,
  MessageFlags,
  PermissionFlagsBits,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
} from 'discord.js';
import type { App } from '../../core/App';
import { COLORS } from '../../config/constants';
import { brandEmbed, errorEmbed, successEmbed } from '../../modules/logging/embeds';
import type { NukeableChannel } from '../../modules/moderation/ModerationService';
import type { SlashCommand } from '../../types/command';
import { clip } from '../../utils/format';
import { replyError } from '../../utils/interactions';
import { ModerationRefused, moderationCommandBuilder } from './shared';

const CONFIRM_TIMEOUT_MS = 30_000;

/** Channels Ocean manages itself must not be wiped: their ids are stored in the database. */
export async function protectedChannelReason(app: App, guildId: string, channelId: string): Promise<string | null> {
  if (await app.logChannels.kindOf(guildId, channelId)) return 'This is an Ocean log channel and cannot be reset.';
  const config = await app.tempVoice.getConfig(guildId);
  if (config?.panelChannelId === channelId) return 'This is the voice control panel channel and cannot be reset.';
  return null;
}

const command: SlashCommand = {
  category: 'moderation',
  audience: 'moderator',
  data: moderationCommandBuilder('nuke', 'Reset a channel: clone it and delete the original with all messages', PermissionFlagsBits.ManageChannels)
    .addChannelOption((option) =>
      option
        .setName('channel')
        .setDescription('Channel to reset (defaults to this one)')
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement),
    )
    .addStringOption((option) => option.setName('reason').setDescription('Reason for the reset').setMaxLength(400)),
  async execute(interaction, app) {
    const picked = interaction.options.getChannel('channel') ?? interaction.channel;
    if (!picked || (picked.type !== ChannelType.GuildText && picked.type !== ChannelType.GuildAnnouncement)) {
      return replyError(interaction, 'Only text and announcement channels can be reset.');
    }
    const channel = picked as NukeableChannel;
    const blocked = await protectedChannelReason(app, interaction.guildId, channel.id);
    if (blocked) return replyError(interaction, blocked);

    if (!(await confirm(interaction, channel))) return;
    const result = await app.moderation.nuke({
      guild: interaction.guild,
      moderator: interaction.member,
      channel,
      reason: interaction.options.getString('reason') ? clip(interaction.options.getString('reason', true), 400) : null,
      invocationId: interaction.id,
    });
    // The reply may live in the deleted channel; the interaction webhook usually still works, but never fail on it.
    await interaction
      .editReply({ embeds: [result.ok ? successEmbed(result.message, 'Channel Reset') : errorEmbed(result.message)], components: [], allowedMentions: { parse: [] } })
      .catch(() => undefined);
    if (!result.ok) throw new ModerationRefused(result.message);
  },
};

async function confirm(interaction: ChatInputCommandInteraction<'cached'>, channel: NukeableChannel): Promise<boolean> {
  const confirmId = `nuke:confirm:${interaction.id}`;
  const cancelId = `nuke:cancel:${interaction.id}`;
  const reply = await interaction.reply({
    embeds: [
      brandEmbed(COLORS.warning)
        .setTitle('Reset this channel?')
        .setDescription(
          `**All messages in ${channel.toString()} will be permanently deleted.** The channel is recreated with the same name, topic, permissions and position.\n\nConfirm within ${CONFIRM_TIMEOUT_MS / 1000} seconds.`,
        ),
    ],
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(confirmId).setStyle(ButtonStyle.Danger).setLabel('Reset Channel'),
        new ButtonBuilder().setCustomId(cancelId).setStyle(ButtonStyle.Secondary).setLabel('Cancel'),
      ),
    ],
    flags: MessageFlags.Ephemeral,
    withResponse: true,
  });
  let click: ButtonInteraction;
  try {
    click = await reply.resource!.message!.awaitMessageComponent({
      componentType: ComponentType.Button,
      filter: (i) => i.user.id === interaction.user.id && (i.customId === confirmId || i.customId === cancelId),
      time: CONFIRM_TIMEOUT_MS,
    });
  } catch {
    await interaction.editReply({ embeds: [errorEmbed('Time is up; the channel was not reset.')], components: [] }).catch(() => undefined);
    return false;
  }
  if (click.customId === cancelId) {
    await click.update({ embeds: [successEmbed('The channel was not reset.', 'Cancelled')], components: [] });
    return false;
  }
  await click.update({ embeds: [brandEmbed(COLORS.warning).setDescription('Resetting the channel…')], components: [] });
  return true;
}

export default command;
