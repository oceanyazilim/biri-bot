import {
  InteractionContextType,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
  type GuildMember,
} from 'discord.js';
import { MAX_VOICE_USER_LIMIT } from '../../config/constants';
import type { App } from '../../core/App';
import { RoomManager, type RoomActionResult, type RoomContext } from '../../modules/tempVoice/RoomManager';
import { buildCloseConfirmation, buildRoomPanel, roomInfoEmbed } from '../../modules/tempVoice/panel';
import type { SlashCommand } from '../../types/command';
import { replyError, replyResult } from '../../utils/interactions';

const withUser = (description: string) => (sub: import('discord.js').SlashCommandSubcommandBuilder) =>
  sub.addUserOption((o) => o.setName('user').setDescription(description).setRequired(true));

const data = new SlashCommandBuilder()
  .setName('voice')
  .setDescription('Manage your temporary voice channel')
  .setContexts(InteractionContextType.Guild)
  .addSubcommand((s) => s.setName('lock').setDescription('Lock your channel so nobody new can join'))
  .addSubcommand((s) => s.setName('unlock').setDescription('Unlock your channel'))
  .addSubcommand((s) => s.setName('hide').setDescription('Hide your channel from the channel list'))
  .addSubcommand((s) => s.setName('show').setDescription('Make your channel visible again'))
  .addSubcommand((s) =>
    s
      .setName('rename')
      .setDescription('Rename your channel')
      .addStringOption((o) => o.setName('name').setDescription('New channel name').setRequired(true).setMaxLength(95)),
  )
  .addSubcommand((s) =>
    s
      .setName('limit')
      .setDescription('Set the user limit of your channel')
      .addIntegerOption((o) => o.setName('limit').setDescription(`0-${MAX_VOICE_USER_LIMIT} (0 = unlimited)`).setRequired(true).setMinValue(0).setMaxValue(MAX_VOICE_USER_LIMIT)),
  )
  .addSubcommand((s) => withUser('Member to permit')(s.setName('permit').setDescription('Allow a member to join even when locked or hidden')))
  .addSubcommand((s) => withUser('Member whose permit to remove')(s.setName('unpermit').setDescription("Remove a member's special access")))
  .addSubcommand((s) => withUser('Member to reject')(s.setName('reject').setDescription('Block a member from your channel and disconnect them')))
  .addSubcommand((s) => withUser('Member to unblock')(s.setName('unblock').setDescription('Remove a block from your channel')))
  .addSubcommand((s) => withUser('Member to disconnect')(s.setName('kick').setDescription('Disconnect a member from your channel (not from the server)')))
  .addSubcommand((s) => withUser('Member who is in another voice channel')(s.setName('pull').setDescription('Move a member from another voice channel into yours')))
  .addSubcommand((s) => withUser('New owner (must be in the channel)')(s.setName('transfer').setDescription('Transfer ownership of your channel')))
  .addSubcommand((s) => s.setName('claim').setDescription('Claim ownership when the owner has left the channel'))
  .addSubcommand((s) => s.setName('info').setDescription('Show information about the channel you are in'))
  .addSubcommand((s) => s.setName('panel').setDescription('Open the private control panel for your channel'))
  .addSubcommand((s) => s.setName('close').setDescription('Close your channel'))
  .addSubcommand((s) => s.setName('hub').setDescription('Staff: publish the persistent voice control panel channel'));

async function target(interaction: ChatInputCommandInteraction<'cached'>): Promise<GuildMember | null> {
  const user = interaction.options.getUser('user', true);
  return interaction.options.getMember('user') ?? (await interaction.guild.members.fetch(user.id).catch(() => null));
}

/** Resolves the caller's room, then runs a room action and answers privately. */
async function run(interaction: ChatInputCommandInteraction<'cached'>, app: App, action: (ctx: RoomContext) => Promise<RoomActionResult>): Promise<void> {
  const context = app.rooms.resolve(interaction.member);
  if (!RoomManager.isContext(context)) return replyError(interaction, context.message);
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  await replyResult(interaction, await action(context));
}

type MemberAction = (rooms: RoomManager, ctx: RoomContext, member: GuildMember) => Promise<RoomActionResult>;
const MEMBER_ACTIONS: Record<string, MemberAction> = {
  permit: (rooms, ctx, member) => rooms.allow(ctx, member),
  unpermit: (rooms, ctx, member) => rooms.disallow(ctx, member),
  reject: (rooms, ctx, member) => rooms.block(ctx, member),
  unblock: (rooms, ctx, member) => rooms.unblock(ctx, member),
  kick: (rooms, ctx, member) => rooms.disconnect(ctx, member),
  transfer: (rooms, ctx, member) => rooms.transfer(ctx, member),
};

const command: SlashCommand = {
  category: 'voice',
  data,
  async execute(interaction, app) {
    const sub = interaction.options.getSubcommand();
    const rooms = app.rooms;
    switch (sub) {
      case 'lock':
        return run(interaction, app, (ctx) => rooms.lock(ctx));
      case 'unlock':
        return run(interaction, app, (ctx) => rooms.unlock(ctx));
      case 'hide':
        return run(interaction, app, (ctx) => rooms.hide(ctx));
      case 'show':
        return run(interaction, app, (ctx) => rooms.show(ctx));
      case 'rename':
        return run(interaction, app, (ctx) => rooms.rename(ctx, interaction.options.getString('name', true)));
      case 'limit':
        return run(interaction, app, (ctx) => rooms.setLimit(ctx, interaction.options.getInteger('limit', true)));
      case 'claim': {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        return replyResult(interaction, await rooms.claim(interaction.member));
      }
      case 'pull': {
        const member = await target(interaction);
        if (!member) return replyError(interaction, 'That member is not in this server.');
        const context = rooms.resolveOwned(interaction.member);
        if (!RoomManager.isContext(context)) return replyError(interaction, context.message);
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        return replyResult(interaction, await rooms.pull(context, member));
      }
      case 'info': {
        const member = interaction.member;
        const room = app.tempVoice.getRoom(member.voice.channelId) ?? app.tempVoice.roomsOwnedBy(interaction.guildId, member.id)[0];
        const channel = room ? app.tempVoice.voiceChannel(interaction.guild, room.channelId) : null;
        if (!room || !channel) return replyError(interaction, 'You are not in a temporary voice channel and do not own one.');
        const details = await rooms.details(interaction.guild, room, channel);
        await interaction.reply({ embeds: [roomInfoEmbed(room, channel, details)], flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
        return;
      }
      case 'panel': {
        const context = rooms.resolve(interaction.member);
        if (!RoomManager.isContext(context)) return replyError(interaction, context.message);
        const details = await rooms.details(interaction.guild, context.room, context.channel);
        await interaction.reply({ ...buildRoomPanel(context.room, context.channel, details), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
        return;
      }
      case 'close': {
        const context = rooms.resolve(interaction.member);
        if (!RoomManager.isContext(context)) return replyError(interaction, context.message);
        await interaction.reply({ ...buildCloseConfirmation(context.channel.id), flags: MessageFlags.Ephemeral });
        return;
      }
      case 'hub': {
        if (!interaction.member.permissions.has(PermissionFlagsBits.ManageGuild) && !(await app.access.isManagement(interaction.member))) {
          return replyError(interaction, 'Only Management can publish the voice control panel.', 'Access Denied');
        }
        const config = await app.tempVoice.getConfig(interaction.guildId);
        if (!config?.enabled) return replyError(interaction, 'Temporary voice channels are not set up. Run `/auto-setup` or `/setup repair`.');
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const result = await app.tempVoice.ensurePanel(interaction.guild, config, { create: true });
        return replyResult(
          interaction,
          result.channelId
            ? { ok: true, message: `The voice control panel is ready in <#${result.channelId}>.`, title: 'Voice Panel' }
            : { ok: false, message: `The panel could not be published${result.error ? `: ${result.error}` : '.'}` },
        );
      }
      default: {
        const action = MEMBER_ACTIONS[sub];
        if (!action) return replyError(interaction, 'Unknown subcommand.');
        const member = await target(interaction);
        if (!member) return replyError(interaction, 'That member is not in this server.');
        return run(interaction, app, (ctx) => action(rooms, ctx, member));
      }
    }
  },
};

export default command;
