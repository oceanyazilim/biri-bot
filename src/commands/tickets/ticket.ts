import { ChannelType, InteractionContextType, MessageFlags, SlashCommandBuilder, type ChatInputCommandInteraction } from 'discord.js';
import type { App } from '../../core/App';
import { brandEmbed } from '../../modules/logging/embeds';
import { openSettingsPanel } from '../../components/settingsPanel';
import {
  isTicketPriority,
  isTicketStatus,
  PRIORITY_LABELS,
  STATUS_LABELS,
  statusLabel,
  TICKET_PRIORITIES,
  TICKET_STATUSES,
} from '../../modules/tickets/views';
import type { SlashCommand } from '../../types/command';
import { clip, discordTimestamp, userMention } from '../../utils/format';
import { replyError, replyResult } from '../../utils/interactions';
import { announce, resolveTicket, sendTranscript, startClose } from './shared';

const numberOption = (sub: import('discord.js').SlashCommandSubcommandBuilder, description: string) =>
  sub.addIntegerOption((o) => o.setName('number').setDescription(description).setMinValue(1));

const data = new SlashCommandBuilder()
  .setName('ticket')
  .setDescription('Demo submission tickets')
  .setContexts(InteractionContextType.Guild)
  .addSubcommand((s) =>
    s
      .setName('add')
      .setDescription('Add a member to this ticket')
      .addUserOption((o) => o.setName('user').setDescription('Member to add').setRequired(true)),
  )
  .addSubcommand((s) =>
    s
      .setName('remove')
      .setDescription('Remove an added member from this ticket')
      .addUserOption((o) => o.setName('user').setDescription('Member to remove').setRequired(true)),
  )
  .addSubcommand((s) =>
    s
      .setName('close')
      .setDescription('Close this ticket')
      .addStringOption((o) => o.setName('reason').setDescription('Closing reason').setMaxLength(500)),
  )
  .addSubcommand((s) => numberOption(s.setName('reopen').setDescription('Reopen an archived ticket'), 'Ticket number (defaults to this channel)'))
  .addSubcommand((s) =>
    s
      .setName('rename')
      .setDescription('Rename this ticket channel')
      .addStringOption((o) => o.setName('name').setDescription('New channel name').setRequired(true).setMaxLength(100)),
  )
  .addSubcommand((s) => s.setName('claim').setDescription('Assign this ticket to yourself'))
  .addSubcommand((s) => s.setName('unclaim').setDescription('Remove the staff assignment'))
  .addSubcommand((s) =>
    s
      .setName('transfer')
      .setDescription('Transfer the staff assignment')
      .addUserOption((o) => o.setName('user').setDescription('Staff member').setRequired(true)),
  )
  .addSubcommand((s) =>
    s
      .setName('priority')
      .setDescription('Change the ticket priority')
      .addStringOption((o) =>
        o.setName('priority').setDescription('Priority').setRequired(true).addChoices(...TICKET_PRIORITIES.map((p) => ({ name: PRIORITY_LABELS[p], value: p }))),
      ),
  )
  .addSubcommand((s) =>
    s
      .setName('status')
      .setDescription('Update the review status')
      .addStringOption((o) =>
        o.setName('status').setDescription('Status').setRequired(true).addChoices(...TICKET_STATUSES.map((st) => ({ name: STATUS_LABELS[st], value: st }))),
      )
      .addStringOption((o) => o.setName('message').setDescription('Optional message posted to the artist').setMaxLength(1500)),
  )
  .addSubcommand((s) => numberOption(s.setName('info').setDescription('View ticket information'), 'Ticket number (defaults to this channel)'))
  .addSubcommand((s) => numberOption(s.setName('transcript').setDescription('Generate a ticket transcript'), 'Ticket number (defaults to this channel)'))
  .addSubcommand((s) =>
    s
      .setName('note')
      .setDescription('Add an internal staff note')
      .addStringOption((o) => o.setName('note').setDescription('Visible to staff only').setRequired(true).setMaxLength(1500)),
  )
  .addSubcommand((s) => s.setName('list').setDescription('List active tickets'))
  .addSubcommand((s) =>
    s
      .setName('panel')
      .setDescription('Create or update the submission panel')
      .addChannelOption((o) => o.setName('channel').setDescription('Channel for the panel (defaults to #tickets)').addChannelTypes(ChannelType.GuildText)),
  )
  .addSubcommand((s) => s.setName('settings').setDescription('Configure the ticket system'));

async function staffOnly(interaction: ChatInputCommandInteraction<'cached'>, app: App): Promise<boolean> {
  if (await app.tickets.canManage(interaction.member)) return true;
  await replyError(interaction, 'Only ticket staff can use this command.', 'Access Denied');
  return false;
}

const command: SlashCommand = {
  category: 'tickets',
  data,
  async execute(interaction, app) {
    const sub = interaction.options.getSubcommand();
    const tickets = app.tickets;

    if (sub === 'list') {
      if (!(await staffOnly(interaction, app))) return;
      const open = await tickets.listOpen(interaction.guildId);
      const settings = await app.settings.get(interaction.guildId);
      const lines = open.map(
        (t) =>
          `**#${String(t.number).padStart(settings.tickets.numberPadding, '0')}** ${t.channelId ? `<#${t.channelId}>` : ''} — ${userMention(t.ownerId)} · ${statusLabel(t)} · ${
            t.claimedById ? userMention(t.claimedById) : 'Unassigned'
          } · ${discordTimestamp(t.openedAt, 'R')}`,
      );
      await interaction.reply({
        embeds: [brandEmbed().setTitle(`Active Tickets (${open.length})`).setDescription(clip(lines.join('\n') || 'There are no active tickets.', 4000))],
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
      return;
    }
    if (sub === 'panel') {
      if (!(await app.access.isManagement(interaction.member))) return replyError(interaction, 'Only Management can manage the submission panel.', 'Access Denied');
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      try {
        const result = await tickets.publishPanel(interaction.guild, interaction.options.getChannel('channel')?.id);
        const picked = interaction.options.getChannel('channel');
        if (picked) await app.resources.set(interaction.guildId, 'channel:tickets', 'TEXT', picked.id);
        return replyResult(interaction, { ok: true, message: result, title: 'Submission Panel' });
      } catch (error) {
        return replyResult(interaction, { ok: false, message: error instanceof Error ? error.message : String(error) });
      }
    }
    if (sub === 'settings') {
      if (!(await app.access.isManagement(interaction.member))) return replyError(interaction, 'Only Management can configure the ticket system.', 'Access Denied');
      return openSettingsPanel(interaction, app, 'tickets');
    }

    const ticket = await resolveTicket(interaction, app, { allowNumber: ['reopen', 'info', 'transcript'].includes(sub) });
    if (!ticket) return;
    const deferred = async (task: () => Promise<{ ok: boolean; message: string; title?: string }>) => {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      await replyResult(interaction, await task());
    };

    switch (sub) {
      case 'add': {
        const user = interaction.options.getUser('user', true);
        const member = interaction.options.getMember('user') ?? (await interaction.guild.members.fetch(user.id).catch(() => null));
        if (!member) return replyError(interaction, 'That member is not in this server.');
        return announce(interaction, await tickets.addMember(interaction.member, ticket, member));
      }
      case 'remove':
        return announce(interaction, await tickets.removeMember(interaction.member, ticket, interaction.options.getUser('user', true).id));
      case 'close':
        return startClose(interaction, app, ticket);
      case 'reopen':
        return deferred(() => tickets.reopen(interaction.member, ticket));
      case 'rename':
        return deferred(() => tickets.rename(interaction.member, ticket, interaction.options.getString('name', true)));
      case 'claim':
        return deferred(() => tickets.claim(interaction.member, ticket));
      case 'unclaim':
        return deferred(() => tickets.unclaim(interaction.member, ticket));
      case 'transfer': {
        const user = interaction.options.getUser('user', true);
        const member = interaction.options.getMember('user') ?? (await interaction.guild.members.fetch(user.id).catch(() => null));
        if (!member) return replyError(interaction, 'That member is not in this server.');
        return deferred(() => tickets.transfer(interaction.member, ticket, member));
      }
      case 'priority': {
        const priority = interaction.options.getString('priority', true);
        if (!isTicketPriority(priority)) return replyError(interaction, 'Invalid priority.');
        return deferred(() => tickets.setPriority(interaction.member, ticket, priority));
      }
      case 'status': {
        const status = interaction.options.getString('status', true);
        if (!isTicketStatus(status)) return replyError(interaction, 'Invalid status.');
        return deferred(() => tickets.setStatus(interaction.member, ticket, status, interaction.options.getString('message')));
      }
      case 'note':
        return deferred(() => tickets.addNote(interaction.member, ticket, interaction.options.getString('note', true)));
      case 'transcript':
        return sendTranscript(interaction, app, ticket);
      case 'info': {
        if (!(await staffOnly(interaction, app))) return;
        const [members, notes] = await Promise.all([tickets.listMembers(ticket.id), tickets.listNotes(ticket.id)]);
        const number = await tickets.number(ticket);
        const embed = brandEmbed()
          .setTitle(`Ticket #${number}`)
          .addFields(
            { name: 'Channel', value: ticket.channelId ? `<#${ticket.channelId}>` : '—', inline: true },
            { name: 'Owner', value: userMention(ticket.ownerId), inline: true },
            { name: 'Status', value: statusLabel(ticket), inline: true },
            { name: 'Priority', value: isTicketPriority(ticket.priority) ? PRIORITY_LABELS[ticket.priority] : ticket.priority, inline: true },
            { name: 'Assigned', value: ticket.claimedById ? userMention(ticket.claimedById) : 'Unassigned', inline: true },
            { name: 'Opened', value: discordTimestamp(ticket.openedAt), inline: true },
            { name: 'Added members', value: members.map((m) => userMention(m.userId)).join(', ') || 'None' },
          );
        if (ticket.artistName || ticket.trackName) embed.addFields({ name: 'Track', value: clip(`${ticket.artistName ?? '—'} — ${ticket.trackName ?? '—'}`, 1024) });
        if (ticket.demoLinks) embed.addFields({ name: 'Demo links', value: clip(ticket.demoLinks, 1024) });
        if (ticket.closedAt) embed.addFields({ name: 'Closed', value: `${discordTimestamp(ticket.closedAt)} by ${userMention(ticket.closedById)}${ticket.closeReason ? `\n${clip(ticket.closeReason, 500)}` : ''}` });
        if (notes.length > 0) {
          embed.addFields({
            name: `Internal notes (${notes.length})`,
            value: clip(notes.slice(-5).map((n) => `${userMention(n.authorId)} ${discordTimestamp(n.createdAt, 'R')}: ${n.content}`).join('\n'), 1024),
          });
        }
        await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
        return;
      }
      default:
        return replyError(interaction, 'Unknown subcommand.');
    }
  },
};

export default command;
