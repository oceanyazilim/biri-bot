import { AttachmentBuilder, MessageFlags, type ChatInputCommandInteraction } from 'discord.js';
import type { App } from '../../core/App';
import type { Ticket } from '../../database/repositories/oceanTypes';
import { brandEmbed, successEmbed } from '../../modules/logging/embeds';
import type { TicketResult } from '../../modules/tickets/TicketService';
import { buildCloseConfirmation } from '../../modules/tickets/views';
import { replyError, replyResult } from '../../utils/interactions';

/** The ticket of the channel the command was used in, or of `number` when given. */
export async function resolveTicket(interaction: ChatInputCommandInteraction<'cached'>, app: App, options: { allowNumber?: boolean } = {}): Promise<Ticket | null> {
  const number = options.allowNumber ? interaction.options.getInteger('number') : null;
  const ticket = number
    ? await app.repos.tickets.findByNumber(interaction.guildId, number)
    : await app.tickets.byChannel(interaction.channelId);
  if (!ticket || ticket.guildId !== interaction.guildId || ticket.deletedAt) {
    await replyError(interaction, number ? `Ticket #${number} was not found.` : 'This command can only be used inside a ticket channel.');
    return null;
  }
  return ticket;
}

/**
 * Posts the add/remove confirmation publicly in the ticket (as in the reference
 * workflow) and answers the caller privately when it failed.
 */
export async function announce(interaction: ChatInputCommandInteraction<'cached'>, result: TicketResult): Promise<void> {
  if (!result.ok) return replyResult(interaction, result);
  await interaction.reply({ embeds: [brandEmbed().setDescription(result.message)], allowedMentions: { parse: [] } });
}

export async function startClose(interaction: ChatInputCommandInteraction<'cached'>, app: App, ticket: Ticket): Promise<void> {
  if (!(await app.tickets.canClose(interaction.member, ticket))) return replyError(interaction, 'You do not have permission to close this ticket.', 'Access Denied');
  if (ticket.closedAt) return replyError(interaction, 'This ticket is already closed.');
  const reason = interaction.options.getString('reason');
  if (reason) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    return replyResult(interaction, await app.tickets.close(interaction.member, ticket, reason));
  }
  await interaction.reply({ ...buildCloseConfirmation(ticket.id, await app.tickets.canManage(interaction.member)), flags: MessageFlags.Ephemeral });
}

export async function sendTranscript(interaction: ChatInputCommandInteraction<'cached'>, app: App, ticket: Ticket): Promise<void> {
  if (!(await app.tickets.canManage(interaction.member))) return replyError(interaction, 'Transcripts are available to authorized staff only.', 'Access Denied');
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const channel = ticket.closedAt ? null : await app.tickets.channelOf(interaction.guild, ticket);
  let file: { html: string; filename: string } | null = null;
  if (channel) {
    file = await app.tickets.createTranscript(interaction.guild, ticket, channel);
  } else {
    const stored = await app.tickets.latestTranscript(ticket.id);
    if (stored) file = { html: stored.html, filename: stored.filename };
  }
  if (!file) {
    await interaction.editReply({ embeds: [brandEmbed().setTitle('No Transcript').setDescription('No transcript is available for this ticket.')] });
    return;
  }
  await interaction.editReply({
    embeds: [successEmbed('Here is the transcript. It is visible only to you.', 'Ticket Transcript')],
    files: [new AttachmentBuilder(Buffer.from(file.html, 'utf8'), { name: file.filename })],
  });
}
