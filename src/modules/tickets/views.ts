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
} from 'discord.js';
import { COLORS } from '../../config/constants';
import type { Ticket, TicketNote } from '../../database/repositories/oceanTypes';
import { customId } from '../../types/command';
import { clip, discordTimestamp, userMention } from '../../utils/format';
import { brandEmbed, brandFooter, parseHexColor } from '../logging/embeds';
import type { GuildSettingsData } from '../settings/schema';
import { describeLink } from './links';

export const TICKET_STATUSES = ['NEW', 'UNDER_REVIEW', 'AWAITING_RESPONSE', 'CHANGES_REQUESTED', 'ACCEPTED', 'REJECTED'] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];

export const STATUS_LABELS: Record<TicketStatus | 'CLOSED', string> = {
  NEW: 'New Submission',
  UNDER_REVIEW: 'Under Review',
  AWAITING_RESPONSE: 'Awaiting Response',
  CHANGES_REQUESTED: 'Changes Requested',
  ACCEPTED: 'Accepted',
  REJECTED: 'Rejected',
  CLOSED: 'Closed',
};

export const TICKET_PRIORITIES = ['LOW', 'NORMAL', 'HIGH', 'URGENT'] as const;
export type TicketPriority = (typeof TICKET_PRIORITIES)[number];
export const PRIORITY_LABELS: Record<TicketPriority, string> = { LOW: 'Low', NORMAL: 'Normal', HIGH: 'High', URGENT: 'Urgent' };

export function isTicketStatus(value: string): value is TicketStatus {
  return (TICKET_STATUSES as readonly string[]).includes(value);
}

export function isTicketPriority(value: string): value is TicketPriority {
  return (TICKET_PRIORITIES as readonly string[]).includes(value);
}

export function statusLabel(ticket: Pick<Ticket, 'status' | 'closedAt'>): string {
  if (ticket.closedAt) return STATUS_LABELS.CLOSED;
  return isTicketStatus(ticket.status) ? STATUS_LABELS[ticket.status] : ticket.status;
}

export function formatTicketNumber(number: number, padding: number): string {
  return String(number).padStart(padding, '0');
}

export function ticketChannelName(settings: GuildSettingsData, number: number): string {
  return settings.tickets.namePattern
    .replace('{number}', formatTicketNumber(number, settings.tickets.numberPadding))
    .toLowerCase()
    .replace(/[^a-z0-9-_{}]+/g, '-')
    .slice(0, 100);
}

const color = (hex: string) => parseHexColor(hex) ?? COLORS.primary;

/** The permanent public panel in #tickets. */
export function buildTicketPanel(settings: GuildSettingsData) {
  const panel = settings.tickets.panel;
  const embed = brandEmbed(color(panel.color))
    .setTitle(panel.title)
    .setDescription(panel.description)
    .setFooter(panel.footer ? { text: panel.footer, ...(brandFooter().iconURL ? { iconURL: brandFooter().iconURL } : {}) } : null)
    .setTimestamp(null);
  const button = new ButtonBuilder().setCustomId(customId('ticket', 'create')).setLabel(panel.buttonLabel).setStyle(ButtonStyle.Secondary);
  if (panel.buttonEmoji) button.setEmoji(panel.buttonEmoji);
  return { embeds: [embed], components: [new ActionRowBuilder<ButtonBuilder>().addComponents(button)] };
}

/** First message inside every ticket: mention, short instructions, Close button. */
export function buildTicketWelcome(settings: GuildSettingsData, ticket: Ticket) {
  const welcome = settings.tickets.welcome;
  const embed = brandEmbed(color(settings.general.embedColor))
    .setTitle(welcome.title)
    .setDescription(welcome.description)
    .setFooter({ text: welcome.footer || 'Ocean' })
    .setTimestamp(null);
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(customId('ticket', 'close', ticket.id)).setLabel('Close').setEmoji('🔒').setStyle(ButtonStyle.Secondary),
  );
  if (settings.tickets.detailsForm) {
    row.addComponents(new ButtonBuilder().setCustomId(customId('ticket', 'details', ticket.id)).setLabel('Demo Details').setStyle(ButtonStyle.Secondary));
  }
  return { content: `${userMention(ticket.ownerId)} Welcome`, embeds: [embed], components: [row], allowedMentions: { users: [ticket.ownerId] } };
}

export function buildCloseConfirmation(ticketId: string, staff: boolean) {
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(customId('ticket', 'closeConfirm', ticketId)).setLabel('Confirm Close').setStyle(ButtonStyle.Danger),
  );
  if (staff) row.addComponents(new ButtonBuilder().setCustomId(customId('ticket', 'closeReason', ticketId)).setLabel('Close With Reason').setStyle(ButtonStyle.Secondary));
  row.addComponents(new ButtonBuilder().setCustomId(customId('ticket', 'closeCancel', ticketId)).setLabel('Cancel').setStyle(ButtonStyle.Secondary));
  return {
    embeds: [brandEmbed().setTitle('Close Ticket').setDescription('Are you sure you want to close this ticket?')],
    components: [row],
  };
}

export function buildCloseReasonModal(ticketId: string): ModalBuilder {
  return new ModalBuilder()
    .setCustomId(customId('ticket', 'closeReasonModal', ticketId))
    .setTitle('Close Ticket')
    .addComponents(
      new ActionRowBuilder<TextInputBuilder>().addComponents(
        new TextInputBuilder().setCustomId('reason').setLabel('Closing reason').setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(500),
      ),
    );
}

export function buildDetailsModal(ticket: Ticket): ModalBuilder {
  const input = (id: string, label: string, style: TextInputStyle, required: boolean, max: number, value?: string | null) => {
    const field = new TextInputBuilder().setCustomId(id).setLabel(label).setStyle(style).setRequired(required).setMaxLength(max);
    if (value) field.setValue(value.slice(0, max));
    return new ActionRowBuilder<TextInputBuilder>().addComponents(field);
  };
  return new ModalBuilder()
    .setCustomId(customId('ticket', 'detailsModal', ticket.id))
    .setTitle('Demo Details')
    .addComponents(
      input('artist', 'Artist name', TextInputStyle.Short, true, 100, ticket.artistName),
      input('track', 'Track name', TextInputStyle.Short, true, 100, ticket.trackName),
      input('link', 'Demo link (HTTPS) — or attach the audio file in the ticket', TextInputStyle.Short, false, 400, ticket.demoLinks.split('\n')[0]),
      input('collaborators', 'Collaborators (optional)', TextInputStyle.Short, false, 200, ticket.collaborators),
      input('notes', 'Additional notes (optional)', TextInputStyle.Paragraph, false, 1000, ticket.submissionNotes),
    );
}

/** Artist-visible summary posted when the details form is submitted. */
export function buildDetailsEmbed(ticket: Ticket): EmbedBuilder {
  const embed = brandEmbed(COLORS.primary, 'Demo Submissions').setTitle('Demo Details');
  embed.addFields(
    { name: 'Artist', value: clip(ticket.artistName ?? '—', 256), inline: true },
    { name: 'Track', value: clip(ticket.trackName ?? '—', 256), inline: true },
  );
  const links = ticket.demoLinks.split('\n').filter(Boolean);
  if (links.length > 0) embed.addFields({ name: 'Demo', value: clip(links.map(describeLink).join('\n'), 1024) });
  if (ticket.collaborators) embed.addFields({ name: 'Collaborators', value: clip(ticket.collaborators, 1024) });
  if (ticket.submissionNotes) embed.addFields({ name: 'Notes', value: clip(ticket.submissionNotes, 1024) });
  return embed;
}

export interface ReviewView {
  ticket: Ticket;
  channelUrl: string | null;
  number: string;
  noteCount: number;
}

/** The staff-only summary in #demo-review. */
export function buildReviewMessage(view: ReviewView) {
  const { ticket } = view;
  const embed = brandEmbed(COLORS.primary, 'Demo Review')
    .setTitle('New Demo Submission')
    .addFields(
      { name: 'Ticket', value: ticket.channelId ? `<#${ticket.channelId}> (#${view.number})` : `#${view.number}`, inline: true },
      { name: 'Submitted by', value: userMention(ticket.ownerId), inline: true },
      { name: 'Status', value: statusLabel(ticket), inline: true },
      { name: 'Assigned A&R', value: ticket.claimedById ? userMention(ticket.claimedById) : 'Unassigned', inline: true },
      { name: 'Priority', value: isTicketPriority(ticket.priority) ? PRIORITY_LABELS[ticket.priority] : ticket.priority, inline: true },
      { name: 'Opened', value: discordTimestamp(ticket.openedAt, 'R'), inline: true },
    );
  if (ticket.artistName || ticket.trackName) {
    embed.addFields({ name: 'Track', value: clip(`${ticket.artistName ?? 'Unknown artist'} — ${ticket.trackName ?? 'Untitled'}`, 1024) });
  }
  const links = ticket.demoLinks.split('\n').filter(Boolean);
  if (links.length > 0) embed.addFields({ name: 'Demo links', value: clip(links.map(describeLink).join('\n'), 1024) });
  if (ticket.attachmentCount > 0) embed.addFields({ name: 'Audio files', value: String(ticket.attachmentCount), inline: true });
  if (view.noteCount > 0) embed.addFields({ name: 'Internal notes', value: String(view.noteCount), inline: true });

  const row = new ActionRowBuilder<ButtonBuilder>();
  if (view.channelUrl && !ticket.closedAt) row.addComponents(new ButtonBuilder().setLabel('Open Ticket').setStyle(ButtonStyle.Link).setURL(view.channelUrl));
  row.addComponents(
    new ButtonBuilder()
      .setCustomId(customId('review', 'claim', ticket.id))
      .setLabel(ticket.claimedById ? 'Unclaim' : 'Claim')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(Boolean(ticket.closedAt)),
    new ButtonBuilder().setCustomId(customId('review', 'menu', ticket.id)).setLabel('Review').setStyle(ButtonStyle.Primary).setDisabled(Boolean(ticket.closedAt)),
  );
  return { embeds: [embed], components: [row], allowedMentions: { parse: [] as [] } };
}

/** Private A&R decision panel, opened from the Review button. */
export function buildReviewMenu(ticket: Ticket, number: string, notes: TicketNote[]) {
  const embed = brandEmbed(COLORS.primary, 'Demo Review')
    .setTitle(`Review — Ticket #${number}`)
    .setDescription(
      `Status: **${statusLabel(ticket)}**\nAssigned A&R: ${ticket.claimedById ? userMention(ticket.claimedById) : 'Unassigned'}\n\n` +
        'Decisions are A&R review outcomes only. They do not create a recording, licensing, royalty or distribution agreement.',
    );
  const recent = notes.slice(-5);
  if (recent.length > 0) {
    embed.addFields({
      name: `Internal notes (${notes.length})`,
      value: clip(recent.map((note) => `${userMention(note.authorId)} ${discordTimestamp(note.createdAt, 'R')}: ${note.content}`).join('\n'), 1024),
    });
  }
  const button = (action: string, label: string, style = ButtonStyle.Secondary) =>
    new ButtonBuilder().setCustomId(customId('review', action, ticket.id)).setLabel(label).setStyle(style);
  return {
    embeds: [embed],
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        button('accept', 'Accept Demo', ButtonStyle.Success),
        button('changes', 'Request Changes'),
        button('reject', 'Reject Demo', ButtonStyle.Danger),
        button('underReview', 'Mark Under Review'),
      ),
      new ActionRowBuilder<ButtonBuilder>().addComponents(button('transfer', 'Transfer Assignment'), button('note', 'Add Internal Note')),
    ],
    allowedMentions: { parse: [] as [] },
  };
}

export function buildDecisionModal(ticketId: string, decision: 'accept' | 'changes' | 'reject'): ModalBuilder {
  const titles = { accept: 'Accept Demo', changes: 'Request Changes', reject: 'Reject Demo' };
  return new ModalBuilder()
    .setCustomId(customId('review', 'decision', decision, ticketId))
    .setTitle(titles[decision])
    .addComponents(
      new ActionRowBuilder<TextInputBuilder>().addComponents(
        new TextInputBuilder()
          .setCustomId('message')
          .setLabel('Message to the artist (posted in the ticket)')
          .setStyle(TextInputStyle.Paragraph)
          .setRequired(decision === 'changes')
          .setMaxLength(1500),
      ),
    );
}

export function buildNoteModal(ticketId: string): ModalBuilder {
  return new ModalBuilder()
    .setCustomId(customId('review', 'noteModal', ticketId))
    .setTitle('Internal Note')
    .addComponents(
      new ActionRowBuilder<TextInputBuilder>().addComponents(
        new TextInputBuilder().setCustomId('note').setLabel('Visible to staff only').setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(1500),
      ),
    );
}

export function buildTransferPicker(ticketId: string) {
  return {
    content: 'Select the staff member who should take over this demo.',
    components: [
      new ActionRowBuilder<UserSelectMenuBuilder>().addComponents(
        new UserSelectMenuBuilder().setCustomId(customId('review', 'transferSelect', ticketId)).setPlaceholder('Staff member').setMinValues(1).setMaxValues(1),
      ),
    ],
  };
}

export function buildStatusSelect(ticketId: string) {
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId(customId('review', 'status', ticketId))
      .setPlaceholder('Set status')
      .addOptions(TICKET_STATUSES.map((status) => ({ label: STATUS_LABELS[status], value: status }))),
  );
}

/** Artist-visible decision notice. Internal notes are never included. */
export function buildDecisionNotice(decision: 'accept' | 'changes' | 'reject', message: string | null): EmbedBuilder {
  const defaults = {
    accept: { title: 'Demo Accepted', text: 'Our A&R team has accepted your demo. A member of our team will follow up with next steps.' },
    changes: { title: 'Changes Requested', text: 'Our A&R team has reviewed your demo and would like to request some changes.' },
    reject: { title: 'Demo Not Selected', text: 'Thank you for your submission. After careful review, this demo has not been selected.' },
  }[decision];
  const embed = brandEmbed(COLORS.primary, 'Demo Submissions')
    .setTitle(defaults.title)
    .setDescription(message ? `${defaults.text}\n\n${message}` : defaults.text);
  if (decision === 'accept') {
    embed.addFields({ name: 'Please note', value: 'This is an A&R review decision. It is not a recording, licensing, royalty or distribution agreement.' });
  }
  return embed;
}
