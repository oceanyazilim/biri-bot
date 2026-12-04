import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  UserSelectMenuBuilder,
  type EmbedBuilder,
  type VoiceBasedChannel,
} from 'discord.js';
import { COLORS, MAX_VOICE_USER_LIMIT, TEMP_VOICE_ROOM_PREFIX } from '../../config/constants';
import type { TempVoiceRoom } from '../../database/repositories/types';
import { customId } from '../../types/command';
import { channelMention, discordTimestamp, userMention } from '../../utils/format';
import { icon, inlineIcon, type PanelIcon } from '../../ui/emojis';
import { brandEmbed } from '../logging/embeds';

export interface RoomDetails {
  memberCount: number;
  userLimit: number;
  blocked: string[];
  allowed: string[];
}

export function roomStatusText(room: TempVoiceRoom): string {
  const access = `${inlineIcon(room.locked ? 'lock' : 'unlock')} ${room.locked ? 'Locked' : 'Unlocked'}`;
  const visibility = `${inlineIcon(room.hidden ? 'hide' : 'show')} ${room.hidden ? 'Hidden' : 'Visible'}`;
  return `${access}\n${visibility}`;
}

export function roomInfoEmbed(room: TempVoiceRoom, channel: VoiceBasedChannel, details: RoomDetails, title = 'Voice Channel Info'): EmbedBuilder {
  const limit = details.userLimit > 0 ? String(details.userLimit) : '∞';
  return brandEmbed(COLORS.primary)
    .setTitle(title)
    .addFields(
      { name: 'Channel', value: `${channelMention(channel.id)}\n${stripRoomPrefix(channel.name)}`, inline: true },
      { name: 'Owner', value: userMention(room.ownerId), inline: true },
      { name: 'Status', value: roomStatusText(room), inline: true },
      { name: 'Members', value: `${details.memberCount}/${limit}`, inline: true },
      { name: 'Blocked', value: String(details.blocked.length), inline: true },
      { name: 'Permitted', value: String(details.allowed.length), inline: true },
      { name: 'Created', value: discordTimestamp(room.createdAt, 'R'), inline: true },
    );
}

/** Removes TEMP_VOICE_ROOM_PREFIX (if any) from the start of a channel name. */
function stripRoomPrefix(name: string): string {
  const prefix: string = TEMP_VOICE_ROOM_PREFIX;
  return prefix && name.startsWith(prefix) ? name.slice(prefix.length) : name;
}

export const ROOM_PANEL_TITLE = 'Voice Channel Management';
export const ROOM_PANEL_DESCRIPTION = 'Manage your personal voice channel using the controls below.';

export function buildRoomPanel(room: TempVoiceRoom, channel: VoiceBasedChannel, details: RoomDetails) {
  const embed = roomInfoEmbed(room, channel, details, ROOM_PANEL_TITLE).setDescription(ROOM_PANEL_DESCRIPTION);
  const id = channel.id;
  const button = (action: string, label: string, emoji: PanelIcon, style = ButtonStyle.Secondary) =>
    new ButtonBuilder().setCustomId(customId('room', action, id)).setLabel(label).setEmoji(icon(emoji)).setStyle(style);
  const first = new ActionRowBuilder<ButtonBuilder>().addComponents(
    button('lock', room.locked ? 'Unlock' : 'Lock', room.locked ? 'unlock' : 'lock'),
    button('hide', room.hidden ? 'Show' : 'Hide', room.hidden ? 'show' : 'hide'),
    button('users', 'Members', 'users', ButtonStyle.Primary),
  );
  const second = new ActionRowBuilder<ButtonBuilder>().addComponents(
    button('settings', 'Rename / Limit', 'edit'),
    button('transfer', 'Transfer', 'crown'),
    button('close', 'Close Channel', 'trash', ButtonStyle.Danger),
  );
  return { embeds: [embed], components: [first, second] };
}

/**
 * Posted in a new room's text chat right after creation: a short management
 * embed plus the room panel controls (every button re-checks authorization).
 */
export function buildRoomWelcome(room: TempVoiceRoom, channel: VoiceBasedChannel, details: RoomDetails) {
  const embed = brandEmbed(COLORS.primary)
    .setTitle(ROOM_PANEL_TITLE)
    .setDescription(`**Owner:** ${userMention(room.ownerId)}\n${ROOM_PANEL_DESCRIPTION}`);
  return { embeds: [embed], components: buildRoomPanel(room, channel, details).components };
}

export const USER_OPERATIONS = {
  kick: { placeholder: 'Select a member to kick from the channel' },
  block: { placeholder: 'Select a member to block' },
  unblock: { placeholder: 'Select a member to unblock' },
  allow: { placeholder: 'Select a member to permit' },
  disallow: { placeholder: 'Select a member to remove the permit from' },
  pull: { placeholder: 'Select a member to pull in (must be in voice)' },
} as const;

export type UserOperation = keyof typeof USER_OPERATIONS;

export function isUserOperation(value: string): value is UserOperation {
  return value in USER_OPERATIONS;
}

/** Discord allows five component rows; `pull` lives on the hub panel and `/voice pull` instead. */
const MANAGEMENT_OPERATIONS: readonly UserOperation[] = ['kick', 'block', 'unblock', 'allow', 'disallow'];

export function buildUserManagement(channelId: string) {
  const rows = MANAGEMENT_OPERATIONS.map((operation) =>
    new ActionRowBuilder<UserSelectMenuBuilder>().addComponents(
      new UserSelectMenuBuilder()
        .setCustomId(customId('room', 'user', operation, channelId))
        .setPlaceholder(USER_OPERATIONS[operation].placeholder)
        .setMinValues(1)
        .setMaxValues(1),
    ),
  );
  return {
    embeds: [brandEmbed().setTitle('Member Management').setDescription('Pick a member from the menu of the action you want to take.')],
    components: rows,
  };
}

export function buildTransferMenu(channelId: string) {
  return {
    embeds: [brandEmbed().setTitle('Transfer Ownership').setDescription('Select a member in the channel to transfer ownership to.')],
    components: [
      new ActionRowBuilder<UserSelectMenuBuilder>().addComponents(
        new UserSelectMenuBuilder()
          .setCustomId(customId('room', 'transferSelect', channelId))
          .setPlaceholder('New channel owner')
          .setMinValues(1)
          .setMaxValues(1),
      ),
    ],
  };
}

export function buildCloseConfirmation(channelId: string) {
  return {
    embeds: [
      brandEmbed(COLORS.warning)
        .setTitle('Close Channel')
        .setDescription('Are you sure you want to close this channel? Everyone inside will be disconnected and the channel will be deleted.'),
    ],
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(customId('room', 'closeYes', channelId)).setLabel('Yes, close it').setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId(customId('room', 'closeNo', channelId)).setLabel('Cancel').setStyle(ButtonStyle.Secondary),
      ),
    ],
  };
}

export function buildSettingsModal(channelId: string, currentName: string, currentLimit: number): ModalBuilder {
  return new ModalBuilder()
    .setCustomId(customId('room', 'settingsModal', channelId))
    .setTitle('Channel Settings')
    .addComponents(
      new ActionRowBuilder<TextInputBuilder>().addComponents(
        new TextInputBuilder()
          .setCustomId('name')
          .setLabel('Channel name')
          .setStyle(TextInputStyle.Short)
          .setRequired(false)
          .setMaxLength(95)
          .setValue(stripRoomPrefix(currentName).slice(0, 95)),
      ),
      new ActionRowBuilder<TextInputBuilder>().addComponents(
        new TextInputBuilder()
          .setCustomId('limit')
          .setLabel(`User limit (0-${MAX_VOICE_USER_LIMIT}, 0 = unlimited)`)
          .setStyle(TextInputStyle.Short)
          .setRequired(false)
          .setMaxLength(2)
          .setValue(String(currentLimit)),
      ),
    );
}

export const HUB_CHANNEL_NAME = '🎛️・voice-panel';
/** Earlier names of the panel channel; such channels are renamed to HUB_CHANNEL_NAME automatically. */
export const LEGACY_HUB_CHANNEL_NAMES: readonly string[] = ['🎛️・biri-y\u00f6netim', '🎛️・oda-paneli'];

/** Quick choices of the panel's limit menu; 0 = no limit. */
export const HUB_LIMIT_CHOICES = [0, 2, 3, 4, 5, 6, 8, 10, 15, 20, 25] as const;

/**
 * The persistent control panel posted in the temp voice category. Its buttons
 * carry no room id: every click acts on the clicking member's own room, so a
 * single message serves everyone and keeps working across restarts.
 */
export function buildHubPanel(creatorChannelId: string) {
  const embed = brandEmbed(COLORS.primary)
    .setTitle('Voice Channel Management')
    .setDescription(
      `**1.** Join ${channelMention(creatorChannelId)} and your channel is created automatically.\n` +
        '**2.** Manage it below. The buttons only affect **your own channel** and only you see the replies.',
    )
    .addFields(
      {
        name: 'Access',
        value: `${inlineIcon('lock')} Nobody you have not permitted can join your locked channel, including administrators and the server owner.`,
      },
      {
        name: 'Members',
        value: `${inlineIcon('pull')} Pull someone who is in voice with \`/voice pull\` • ${inlineIcon('allow')} permit • ${inlineIcon('block')} block`,
      },
      {
        name: 'Channel',
        value: `${inlineIcon('edit')} Name and limit • ${inlineIcon('crown')} transfer ownership • ${inlineIcon('trash')} close`,
      },
    )
    .setFooter({ text: 'Ocean • Voice Channels' });
  const button = (action: string, label: string, emoji: PanelIcon, style = ButtonStyle.Secondary) =>
    new ButtonBuilder().setCustomId(customId('hub', action)).setLabel(label).setEmoji(icon(emoji)).setStyle(style);
  return {
    embeds: [embed],
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        button('lock', 'Lock', 'lock'),
        button('unlock', 'Unlock', 'unlock'),
        button('hide', 'Hide', 'hide'),
        button('show', 'Show', 'show'),
        button('info', 'Info', 'info', ButtonStyle.Primary),
      ),
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        button('pull', 'Pull', 'pull', ButtonStyle.Success),
        button('kick', 'Kick', 'kick'),
        button('block', 'Block', 'block'),
        button('unblock', 'Unblock', 'unblock'),
        button('allow', 'Permit', 'allow'),
      ),
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        button('disallow', 'Remove Permit', 'disallow'),
        button('settings', 'Rename / Limit', 'edit'),
        button('transfer', 'Transfer', 'crown'),
        button('close', 'Close Channel', 'trash', ButtonStyle.Danger),
      ),
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(customId('hub', 'limit'))
          .setPlaceholder('User Limit')
          .addOptions(
            HUB_LIMIT_CHOICES.map((limit) => ({
              label: limit === 0 ? 'Unlimited' : `${limit} members`,
              value: String(limit),
              emoji: icon(limit === 0 ? 'infinity' : 'users'),
            })),
          ),
      ),
    ],
  };
}

/** A single user picker for one operation, used by the control panel. */
export function buildUserPicker(operation: UserOperation, channelId: string) {
  return {
    components: [
      new ActionRowBuilder<UserSelectMenuBuilder>().addComponents(
        new UserSelectMenuBuilder()
          .setCustomId(customId('room', 'user', operation, channelId))
          .setPlaceholder(USER_OPERATIONS[operation].placeholder)
          .setMinValues(1)
          .setMaxValues(1),
      ),
    ],
  };
}

/** Buttons under the locked-room warning: the room owner admits or turns away the member. */
export function buildEntryRequestButtons(channelId: string, userId: string) {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(customId('entry', 'allow', channelId, userId))
      .setLabel('Allow')
      .setEmoji(icon('allow'))
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(customId('entry', 'deny', channelId, userId))
      .setLabel('Deny')
      .setEmoji(icon('disallow'))
      .setStyle(ButtonStyle.Danger),
  );
}
