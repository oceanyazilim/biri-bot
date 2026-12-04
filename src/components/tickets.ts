import { MessageFlags } from 'discord.js';
import type { App } from '../core/App';
import type { Ticket } from '../database/repositories/oceanTypes';
import { brandEmbed } from '../modules/logging/embeds';
import {
  buildCloseConfirmation,
  buildCloseReasonModal,
  buildDecisionModal,
  buildDetailsModal,
  buildNoteModal,
  buildReviewMenu,
  buildTransferPicker,
} from '../modules/tickets/views';
import type { ComponentHandler, ComponentInteraction } from '../types/command';
import { replyError, replyResult } from '../utils/interactions';

async function loadTicket(interaction: ComponentInteraction, app: App, id: string | undefined): Promise<Ticket | null> {
  const ticket = id ? await app.tickets.byId(id) : null;
  if (!ticket || ticket.guildId !== interaction.guildId || ticket.deletedAt) {
    await replyError(interaction, 'This ticket no longer exists.');
    return null;
  }
  return ticket;
}

/** Buttons and modals of the public panel and of ticket channels. */
export const ticketHandler: ComponentHandler = {
  prefix: 'ticket',
  async handle(interaction, app, [action, id]) {
    if (action === 'create') {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const result = await app.tickets.create(interaction.member);
      await replyResult(interaction, result);
      return;
    }
    const ticket = await loadTicket(interaction, app, id);
    if (!ticket) return;

    switch (action) {
      case 'close': {
        if (!(await app.tickets.canClose(interaction.member, ticket))) return replyError(interaction, 'You do not have permission to close this ticket.', 'Access Denied');
        if (ticket.closedAt) return replyError(interaction, 'This ticket is already closed.');
        await interaction.reply({ ...buildCloseConfirmation(ticket.id, await app.tickets.canManage(interaction.member)), flags: MessageFlags.Ephemeral });
        return;
      }
      case 'closeCancel':
        if (interaction.isButton()) await interaction.update({ embeds: [brandEmbed().setDescription('The ticket was not closed.')], components: [] });
        return;
      case 'closeConfirm': {
        if (!interaction.isButton()) return;
        await interaction.update({ embeds: [brandEmbed().setDescription('Closing the ticket…')], components: [] });
        const result = await app.tickets.close(interaction.member, ticket, null);
        await interaction.editReply({ embeds: [brandEmbed().setTitle(result.title ?? 'Close Ticket').setDescription(result.message)], components: [] }).catch(() => undefined);
        return;
      }
      case 'closeReason':
        if (!interaction.isButton()) return;
        if (!(await app.tickets.canManage(interaction.member))) return replyError(interaction, 'Only staff can add a closing reason.', 'Access Denied');
        await interaction.showModal(buildCloseReasonModal(ticket.id));
        return;
      case 'closeReasonModal': {
        if (!interaction.isModalSubmit()) return;
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        await replyResult(interaction, await app.tickets.close(interaction.member, ticket, interaction.fields.getTextInputValue('reason')));
        return;
      }
      case 'details': {
        if (!interaction.isButton()) return;
        const allowed = (await app.tickets.isParticipant(ticket, interaction.user.id)) || (await app.tickets.canManage(interaction.member));
        if (!allowed) return replyError(interaction, 'Only participants of this ticket can submit details.', 'Access Denied');
        if (ticket.closedAt) return replyError(interaction, 'This ticket is closed.');
        await interaction.showModal(buildDetailsModal(ticket));
        return;
      }
      case 'detailsModal': {
        if (!interaction.isModalSubmit()) return;
        const field = (name: string) => interaction.fields.getTextInputValue(name) ?? '';
        const result = await app.tickets.submitDetails(interaction.member, ticket, {
          artist: field('artist'),
          track: field('track'),
          link: field('link'),
          collaborators: field('collaborators'),
          notes: field('notes'),
        });
        if (!result.ok || !result.ticket) return replyResult(interaction, result);
        await interaction.reply({ embeds: [app.tickets.detailsEmbed(result.ticket)], allowedMentions: { parse: [] } });
        return;
      }
      default:
        return replyError(interaction, 'This button is no longer valid.');
    }
  },
};

/** The A&R workflow in #demo-review. Every action re-checks staff access. */
export const reviewHandler: ComponentHandler = {
  prefix: 'review',
  async handle(interaction, app, args) {
    const [action] = args;
    const id = action === 'decision' ? args[2] : args[1];
    const ticket = await loadTicket(interaction, app, id);
    if (!ticket) return;
    if (!(await app.tickets.canManage(interaction.member))) return replyError(interaction, 'Only A&R staff can review demos.', 'Access Denied');
    const ephemeral = async (task: () => Promise<{ ok: boolean; message: string; title?: string }>) => {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      await replyResult(interaction, await task());
    };

    switch (action) {
      case 'claim':
        return ephemeral(() => (ticket.claimedById === interaction.user.id ? app.tickets.unclaim(interaction.member, ticket) : app.tickets.claim(interaction.member, ticket)));
      case 'menu': {
        const notes = await app.tickets.listNotes(ticket.id);
        await interaction.reply({ ...buildReviewMenu(ticket, await app.tickets.number(ticket), notes), flags: MessageFlags.Ephemeral });
        return;
      }
      case 'accept':
      case 'changes':
      case 'reject':
        if (!interaction.isButton()) return;
        await interaction.showModal(buildDecisionModal(ticket.id, action));
        return;
      case 'decision': {
        if (!interaction.isModalSubmit()) return;
        const decision = args[1];
        const status = decision === 'accept' ? 'ACCEPTED' : decision === 'changes' ? 'CHANGES_REQUESTED' : decision === 'reject' ? 'REJECTED' : null;
        if (!status) return replyError(interaction, 'Unknown decision.');
        const message = interaction.fields.getTextInputValue('message').trim() || null;
        return ephemeral(() => app.tickets.setStatus(interaction.member, ticket, status, message));
      }
      case 'underReview':
        return ephemeral(() => app.tickets.setStatus(interaction.member, ticket, 'UNDER_REVIEW'));
      case 'transfer':
        await interaction.reply({ ...buildTransferPicker(ticket.id), flags: MessageFlags.Ephemeral });
        return;
      case 'transferSelect': {
        if (!interaction.isUserSelectMenu()) return;
        const userId = interaction.values[0];
        const member = userId ? await interaction.guild.members.fetch(userId).catch(() => null) : null;
        if (!member) return replyError(interaction, 'That member is not in this server.');
        return ephemeral(() => app.tickets.transfer(interaction.member, ticket, member));
      }
      case 'note':
        if (!interaction.isButton()) return;
        await interaction.showModal(buildNoteModal(ticket.id));
        return;
      case 'noteModal':
        if (!interaction.isModalSubmit()) return;
        return ephemeral(() => app.tickets.addNote(interaction.member, ticket, interaction.fields.getTextInputValue('note')));
      default:
        return replyError(interaction, 'This button is no longer valid.');
    }
  },
};
