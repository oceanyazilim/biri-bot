import {
  AttachmentBuilder,
  ChannelType,
  OverwriteType,
  PermissionFlagsBits,
  type CategoryChannel,
  type Guild,
  type GuildMember,
  type Message,
  type OverwriteResolvable,
  type TextChannel,
} from 'discord.js';
import { COLORS } from '../../config/constants';
import type { AccessService, OceanRole } from '../../core/permissions/access';
import type { Ticket, TicketRepository } from '../../database/repositories/oceanTypes';
import type { SelfActionRegistry } from '../../services/SelfActionRegistry';
import { KeyedMutex } from '../../utils/async';
import { describeError, isUnknownResource } from '../../utils/discordErrors';
import { clip, discordTimestamp, formatDuration, userMention } from '../../utils/format';
import type { Logger } from '../../utils/logger';
import { brandEmbed } from '../logging/embeds';
import type { LogChannelService } from '../logging/LogChannelService';
import type { LogDispatcher } from '../logging/LogDispatcher';
import { ARCHIVE_CATEGORY } from '../setup/layout';
import { BOT_CHANNEL_ALLOW, botId } from '../setup/permissions';
import type { ResourceService, SettingsService } from '../settings/SettingsService';
import type { GuildSettingsData } from '../settings/schema';
import { extractLinks, isAudioAttachment, mergeLinks, validateHttpsUrl } from './links';
import { renderTranscript, toTranscriptMessage, transcriptFilename, type TranscriptMessage } from './transcript';
import {
  buildDecisionNotice,
  buildDetailsEmbed,
  buildReviewMessage,
  buildTicketPanel,
  buildTicketWelcome,
  formatTicketNumber,
  PRIORITY_LABELS,
  STATUS_LABELS,
  statusLabel,
  ticketChannelName,
  type TicketPriority,
  type TicketStatus,
} from './views';

export interface TicketResult {
  ok: boolean;
  message: string;
  title?: string;
}

const ok = (message: string, title?: string): TicketResult => ({ ok: true, message, ...(title ? { title } : {}) });
const fail = (message: string, title?: string): TicketResult => ({ ok: false, message, ...(title ? { title } : {}) });

const PARTICIPANT_ALLOW =
  PermissionFlagsBits.ViewChannel |
  PermissionFlagsBits.SendMessages |
  PermissionFlagsBits.ReadMessageHistory |
  PermissionFlagsBits.AttachFiles |
  PermissionFlagsBits.EmbedLinks;
/** Explicitly denied so ticket participants can never manage the channel even if a role would allow it. */
const PARTICIPANT_DENY = PermissionFlagsBits.ManageChannels | PermissionFlagsBits.ManageRoles | PermissionFlagsBits.ManageWebhooks | PermissionFlagsBits.ManageMessages;
const STAFF_ALLOW = PARTICIPANT_ALLOW | PermissionFlagsBits.ManageMessages;
const MAX_COLLABORATORS = 20;
const CATEGORY_CHANNEL_LIMIT = 50;
const DELETE_DELAY_MS = 5_000;

/**
 * Ocean's native demo ticket system. Every action re-validates authorization
 * server-side; buttons are never treated as permission.
 */
export class TicketService {
  private readonly locks = new KeyedMutex();
  /** channelId → ticketId for live (open or archived) ticket channels. */
  private readonly channels = new Map<string, string>();

  constructor(
    private readonly repo: TicketRepository,
    private readonly settings: SettingsService,
    private readonly resources: ResourceService,
    private readonly access: AccessService,
    private readonly logChannels: LogChannelService,
    private readonly dispatcher: LogDispatcher,
    private readonly selfActions: SelfActionRegistry,
    private readonly logger: Logger,
  ) {}

  // ───────────────────────────── lookups ─────────────────────────────

  isTicketChannel(channelId: string): boolean {
    return this.channels.has(channelId);
  }

  async byChannel(channelId: string): Promise<Ticket | null> {
    const ticket = await this.repo.findByChannel(channelId);
    if (ticket && !ticket.deletedAt) this.channels.set(channelId, ticket.id);
    return ticket && !ticket.deletedAt ? ticket : null;
  }

  byId(id: string): Promise<Ticket | null> {
    return this.repo.findById(id);
  }

  async number(ticket: Ticket): Promise<string> {
    const settings = await this.settings.get(ticket.guildId);
    return formatTicketNumber(ticket.number, settings.tickets.numberPadding);
  }

  channelUrl(ticket: Ticket): string | null {
    return ticket.channelId ? `https://discord.com/channels/${ticket.guildId}/${ticket.channelId}` : null;
  }

  listOpen(guildId: string) {
    return this.repo.listOpen(guildId);
  }

  listMembers(ticketId: string) {
    return this.repo.listMembers(ticketId);
  }

  listNotes(ticketId: string) {
    return this.repo.listNotes(ticketId);
  }

  async isParticipant(ticket: Ticket, userId: string): Promise<boolean> {
    if (ticket.ownerId === userId) return true;
    return (await this.repo.listMembers(ticket.id)).some((member) => member.userId === userId);
  }

  // ───────────────────────────── panel ─────────────────────────────

  /** Creates or updates the submission panel. Reuses the stored message, so it is never duplicated. */
  async publishPanel(guild: Guild, channelId?: string): Promise<string> {
    const settings = await this.settings.get(guild.id);
    const targetId = channelId ?? (await this.resources.id(guild.id, 'channel:tickets'));
    if (!targetId) throw new Error('No ticket channel is configured. Run /auto-setup or choose a channel.');
    const channel = guild.channels.cache.get(targetId) ?? (await guild.channels.fetch(targetId).catch(() => null));
    if (!channel || channel.type !== ChannelType.GuildText) throw new Error('The ticket channel no longer exists.');
    const payload = { ...buildTicketPanel(settings), allowedMentions: { parse: [] as [] } };
    const stored = await this.resources.get(guild.id, 'message:ticket-panel');
    const existing = stored?.channelId === channel.id ? await channel.messages.fetch(stored.discordId).catch(() => null) : null;
    const message = existing ? await existing.edit(payload) : await channel.send(payload);
    await this.resources.set(guild.id, 'message:ticket-panel', 'MESSAGE', message.id, channel.id);
    return existing ? `Panel updated in <#${channel.id}>` : `Panel published in <#${channel.id}>`;
  }

  // ───────────────────────────── creation ─────────────────────────────

  async create(member: GuildMember): Promise<TicketResult & { channelId?: string }> {
    const guild = member.guild;
    const settings = await this.settings.get(guild.id);
    if (!settings.modules.tickets) return fail('Demo submissions are currently closed.', 'Unable to Create Ticket');
    if (member.user.bot) return fail('Bots cannot open tickets.', 'Unable to Create Ticket');

    return this.locks.run(`create:${guild.id}:${member.id}`, async () => {
      const cooldownMs = settings.tickets.cooldownSec * 1000;
      if (cooldownMs > 0) {
        const last = await this.repo.lastCreatedByOwner(guild.id, member.id);
        const elapsed = last ? Date.now() - last.openedAt.getTime() : Number.POSITIVE_INFINITY;
        if (elapsed < cooldownMs) {
          return fail(`Please wait ${formatDuration(Math.ceil((cooldownMs - elapsed) / 1000))} before opening another ticket.`, 'Unable to Create Ticket');
        }
      }

      const created = await this.repo.createIfUnderLimit(guild.id, member.id, settings.tickets.maxActivePerUser);
      if (!created.ok) {
        const existing = created.open.find((ticket) => ticket.channelId);
        return fail(
          `You already have an active demo submission ticket${existing?.channelId ? `: <#${existing.channelId}>` : '.'}`,
          'Unable to Create Ticket',
        );
      }
      let ticket = created.ticket;

      let channel: TextChannel;
      try {
        const parent = await this.ticketCategory(guild);
        channel = await guild.channels.create({
          name: ticketChannelName(settings, ticket.number),
          type: ChannelType.GuildText,
          parent: parent?.id ?? null,
          topic: `Demo submission by ${member.user.tag} (${member.id})`,
          permissionOverwrites: await this.overwrites(guild, ticket, [], 'open'),
          reason: `Ocean: ticket ${ticket.number} for ${member.user.tag}`,
        });
        this.selfActions.register(guild.id, 'CHANNEL_CREATE', channel.id);
      } catch (error) {
        this.logger.warn({ err: error, guildId: guild.id }, 'Ticket channel could not be created');
        await this.repo.update(ticket.id, { deletedAt: new Date() });
        await this.repo.close(ticket.id, { closedById: guild.client.user.id, closeReason: 'Channel creation failed' });
        return fail(`The ticket channel could not be created: ${describeError(error)}`, 'Unable to Create Ticket');
      }

      ticket = (await this.repo.update(ticket.id, { channelId: channel.id })) ?? ticket;
      this.channels.set(channel.id, ticket.id);
      await this.repo.addEvent(ticket.id, guild.id, 'CREATED', member.id);
      await channel.send(buildTicketWelcome(settings, ticket)).catch((error: unknown) => this.logger.warn({ err: error }, 'Ticket welcome failed'));

      if (settings.modules.demoReview) await this.postReview(guild, ticket, settings);
      const number = formatTicketNumber(ticket.number, settings.tickets.numberPadding);
      this.dispatcher.enqueue(
        guild.id,
        'TICKET',
        brandEmbed(COLORS.primary, 'Tickets')
          .setTitle('Ticket Opened')
          .setDescription(`**Ticket:** <#${channel.id}> (#${number})\n**Owner:** ${userMention(member.id)} \`${member.user.tag}\``),
      );
      return { ok: true, title: 'Ticket Created', message: `Your demo submission ticket has been created: <#${channel.id}>`, channelId: channel.id };
    });
  }

  private async ticketCategory(guild: Guild): Promise<CategoryChannel | null> {
    for (const key of ['category:tickets', 'category:support']) {
      const id = await this.resources.id(guild.id, key);
      const category = id ? guild.channels.cache.get(id) : undefined;
      if (category?.type === ChannelType.GuildCategory && category.children.cache.size < CATEGORY_CHANNEL_LIMIT) return category;
    }
    return null;
  }

  private async staffRoles(guild: Guild, settings: GuildSettingsData): Promise<string[]> {
    const roles: OceanRole[] = ['administrator', 'management', 'ar'];
    if (settings.tickets.supportAccess) roles.push('support');
    if (settings.tickets.moderatorAccess) roles.push('moderator');
    const ids = await Promise.all(roles.map((role) => this.access.roleId(guild.id, role)));
    return ids.filter((id): id is string => Boolean(id && guild.roles.cache.has(id)));
  }

  /**
   * The complete overwrite set for a ticket channel:
   * @everyone denied; owner and collaborators allowed (read-only when closed,
   * removed when archived); configured staff roles allowed; Ocean allowed.
   */
  private async overwrites(guild: Guild, ticket: Ticket, collaboratorIds: string[], state: 'open' | 'closed' | 'archived'): Promise<OverwriteResolvable[]> {
    const settings = await this.settings.get(guild.id);
    const result: OverwriteResolvable[] = [
      { id: guild.roles.everyone.id, type: OverwriteType.Role, deny: PermissionFlagsBits.ViewChannel },
      { id: botId(guild), type: OverwriteType.Member, allow: BOT_CHANNEL_ALLOW },
    ];
    for (const roleId of await this.staffRoles(guild, settings)) result.push({ id: roleId, type: OverwriteType.Role, allow: STAFF_ALLOW });
    for (const userId of new Set([ticket.ownerId, ...collaboratorIds])) {
      if (state === 'open') result.push({ id: userId, type: OverwriteType.Member, allow: PARTICIPANT_ALLOW, deny: PARTICIPANT_DENY });
      else if (state === 'closed')
        result.push({ id: userId, type: OverwriteType.Member, allow: PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ReadMessageHistory, deny: PARTICIPANT_DENY | PermissionFlagsBits.SendMessages | PermissionFlagsBits.AddReactions });
      else result.push({ id: userId, type: OverwriteType.Member, deny: PermissionFlagsBits.ViewChannel });
    }
    return result;
  }

  private async applyOverwrites(guild: Guild, ticket: Ticket, state: 'open' | 'closed' | 'archived'): Promise<void> {
    const channel = await this.channelOf(guild, ticket);
    if (!channel) return;
    const members = (await this.repo.listMembers(ticket.id)).map((m) => m.userId);
    this.selfActions.register(guild.id, 'OVERWRITE_UPDATE', channel.id);
    await channel.permissionOverwrites.set(await this.overwrites(guild, ticket, members, state), `Ocean: ticket ${ticket.number} ${state}`);
  }

  async channelOf(guild: Guild, ticket: Ticket): Promise<TextChannel | null> {
    if (!ticket.channelId) return null;
    const channel = guild.channels.cache.get(ticket.channelId) ?? (await guild.channels.fetch(ticket.channelId).catch(() => null));
    return channel?.type === ChannelType.GuildText ? channel : null;
  }

  // ───────────────────────────── authorization ─────────────────────────────

  canManage(member: GuildMember): Promise<boolean> {
    return this.access.isTicketStaff(member);
  }

  /** The owner may close their own ticket; collaborators may not. */
  async canClose(member: GuildMember, ticket: Ticket): Promise<boolean> {
    return member.id === ticket.ownerId || (await this.canManage(member));
  }

  // ───────────────────────────── members ─────────────────────────────

  async addMember(actor: GuildMember, ticket: Ticket, target: GuildMember): Promise<TicketResult> {
    const staff = await this.canManage(actor);
    const settings = await this.settings.get(actor.guild.id);
    if (!staff && !(actor.id === ticket.ownerId && settings.tickets.ownerCanAddMembers)) return fail('You do not have permission to add members to this ticket.', 'Access Denied');
    if (ticket.closedAt) return fail('This ticket is closed.');
    if (target.user.bot) return fail('Bots cannot be added to tickets.');
    if (target.id === ticket.ownerId) return fail('The ticket owner already has access.');
    const members = await this.repo.listMembers(ticket.id);
    if (members.length >= MAX_COLLABORATORS) return fail(`A ticket can have at most ${MAX_COLLABORATORS} added members.`);
    if (!(await this.repo.addMember(ticket.id, target.id, actor.id))) return fail(`${userMention(target.id)} is already in this ticket.`);
    try {
      await this.applyOverwrites(actor.guild, ticket, 'open');
    } catch (error) {
      await this.repo.removeMember(ticket.id, target.id);
      return fail(`Permissions could not be updated: ${describeError(error)}`);
    }
    await this.repo.addEvent(ticket.id, ticket.guildId, 'MEMBER_ADDED', actor.id, { userId: target.id });
    return ok(`${userMention(target.id)} added to ticket <#${ticket.channelId}>`);
  }

  async removeMember(actor: GuildMember, ticket: Ticket, targetId: string): Promise<TicketResult> {
    const staff = await this.canManage(actor);
    const settings = await this.settings.get(actor.guild.id);
    if (!staff && !(actor.id === ticket.ownerId && settings.tickets.ownerCanAddMembers)) return fail('You do not have permission to remove members from this ticket.', 'Access Denied');
    if (targetId === ticket.ownerId) return fail('The ticket owner cannot be removed.');
    if (!(await this.repo.removeMember(ticket.id, targetId))) return fail(`${userMention(targetId)} is not an added member of this ticket.`);
    try {
      await this.applyOverwrites(actor.guild, ticket, ticket.closedAt ? 'closed' : 'open');
      // Remove the leftover member overwrite entirely.
      const channel = await this.channelOf(actor.guild, ticket);
      await channel?.permissionOverwrites.delete(targetId, 'Ocean: removed from ticket').catch(() => undefined);
    } catch (error) {
      await this.repo.addMember(ticket.id, targetId, actor.id);
      return fail(`Permissions could not be updated: ${describeError(error)}`);
    }
    await this.repo.addEvent(ticket.id, ticket.guildId, 'MEMBER_REMOVED', actor.id, { userId: targetId });
    return ok(`${userMention(targetId)} removed from ticket <#${ticket.channelId}>`);
  }

  // ───────────────────────────── staff actions ─────────────────────────────

  async claim(actor: GuildMember, ticket: Ticket): Promise<TicketResult> {
    if (!(await this.canManage(actor))) return fail('Only ticket staff can claim tickets.', 'Access Denied');
    if (ticket.closedAt) return fail('This ticket is closed.');
    if (ticket.claimedById === actor.id) return fail('You have already claimed this ticket.');
    if (ticket.claimedById) return fail(`This ticket is assigned to ${userMention(ticket.claimedById)}. Use transfer to reassign it.`);
    const updated = await this.repo.update(ticket.id, { claimedById: actor.id, ...(ticket.status === 'NEW' ? { status: 'UNDER_REVIEW' } : {}) });
    await this.repo.addEvent(ticket.id, ticket.guildId, 'CLAIMED', actor.id);
    if (updated) await this.refreshReview(actor.guild, updated);
    return ok(`You are now assigned to ticket <#${ticket.channelId}>.`, 'Ticket Claimed');
  }

  async unclaim(actor: GuildMember, ticket: Ticket): Promise<TicketResult> {
    if (!(await this.canManage(actor))) return fail('Only ticket staff can change assignments.', 'Access Denied');
    if (!ticket.claimedById) return fail('This ticket is not assigned.');
    if (ticket.claimedById !== actor.id && !(await this.access.isManagement(actor))) return fail('Only the assigned staff member or Management can remove this assignment.');
    const updated = await this.repo.update(ticket.id, { claimedById: null });
    await this.repo.addEvent(ticket.id, ticket.guildId, 'UNCLAIMED', actor.id);
    if (updated) await this.refreshReview(actor.guild, updated);
    return ok('The ticket is now unassigned.', 'Assignment Removed');
  }

  async transfer(actor: GuildMember, ticket: Ticket, target: GuildMember): Promise<TicketResult> {
    if (!(await this.canManage(actor))) return fail('Only ticket staff can transfer assignments.', 'Access Denied');
    if (ticket.closedAt) return fail('This ticket is closed.');
    if (!(await this.canManage(target))) return fail(`${userMention(target.id)} is not ticket staff.`);
    if (ticket.claimedById && ticket.claimedById !== actor.id && !(await this.access.isManagement(actor))) {
      return fail('Only the assigned staff member or Management can transfer this ticket.');
    }
    if (ticket.claimedById === target.id) return fail(`${userMention(target.id)} is already assigned.`);
    const updated = await this.repo.update(ticket.id, { claimedById: target.id });
    await this.repo.addEvent(ticket.id, ticket.guildId, 'TRANSFERRED', actor.id, { from: ticket.claimedById, to: target.id });
    if (updated) await this.refreshReview(actor.guild, updated);
    return ok(`Assignment transferred to ${userMention(target.id)}.`, 'Assignment Transferred');
  }

  async setPriority(actor: GuildMember, ticket: Ticket, priority: TicketPriority): Promise<TicketResult> {
    if (!(await this.canManage(actor))) return fail('Only ticket staff can change the priority.', 'Access Denied');
    const updated = await this.repo.update(ticket.id, { priority });
    await this.repo.addEvent(ticket.id, ticket.guildId, 'PRIORITY', actor.id, { priority });
    if (updated) await this.refreshReview(actor.guild, updated);
    return ok(`Priority set to **${PRIORITY_LABELS[priority]}**.`, 'Priority Updated');
  }

  /**
   * Changes the review status. Decisions can carry a message for the artist,
   * posted in the ticket; internal notes are never posted there.
   */
  async setStatus(actor: GuildMember, ticket: Ticket, status: TicketStatus, artistMessage: string | null = null): Promise<TicketResult> {
    if (!(await this.access.isReviewer(actor)) && !(await this.canManage(actor))) return fail('Only A&R staff can update the review status.', 'Access Denied');
    if (ticket.closedAt) return fail('This ticket is closed. Reopen it first.');
    const updated = await this.repo.update(ticket.id, { status, ...(ticket.claimedById ? {} : { claimedById: actor.id }) });
    await this.repo.addEvent(ticket.id, ticket.guildId, 'STATUS', actor.id, { from: ticket.status, to: status });
    const decision = status === 'ACCEPTED' ? 'accept' : status === 'CHANGES_REQUESTED' ? 'changes' : status === 'REJECTED' ? 'reject' : null;
    const channel = await this.channelOf(actor.guild, ticket);
    if (channel && (decision || artistMessage)) {
      const embed = decision
        ? buildDecisionNotice(decision, artistMessage)
        : brandEmbed(COLORS.primary, 'Demo Submissions').setTitle(STATUS_LABELS[status]).setDescription(artistMessage ?? '');
      await channel.send({ content: userMention(ticket.ownerId), embeds: [embed], allowedMentions: { users: [ticket.ownerId] } }).catch(() => undefined);
    }
    if (updated) await this.refreshReview(actor.guild, updated);
    this.dispatcher.enqueue(
      actor.guild.id,
      'TICKET',
      brandEmbed(COLORS.primary, 'Tickets')
        .setTitle('Review Status Changed')
        .setDescription(`**Ticket:** <#${ticket.channelId}> (#${await this.number(ticket)})\n**Status:** ${STATUS_LABELS[status]}\n**By:** ${userMention(actor.id)}`),
    );
    return ok(`Status set to **${STATUS_LABELS[status]}**.`, 'Status Updated');
  }

  async rename(actor: GuildMember, ticket: Ticket, rawName: string): Promise<TicketResult> {
    if (!(await this.canManage(actor))) return fail('Only ticket staff can rename tickets.', 'Access Denied');
    const name = rawName.trim().toLowerCase().replace(/\s+/g, '-').replace(/[^\p{L}\p{N}_-]/gu, '').slice(0, 100);
    if (!name) return fail('Enter a valid channel name.');
    const channel = await this.channelOf(actor.guild, ticket);
    if (!channel) return fail('The ticket channel no longer exists.');
    try {
      this.selfActions.register(actor.guild.id, 'CHANNEL_UPDATE', channel.id);
      await channel.setName(name, `Ocean: renamed by ${actor.user.tag}`);
    } catch (error) {
      return fail(`The channel could not be renamed: ${describeError(error)}`);
    }
    await this.repo.addEvent(ticket.id, ticket.guildId, 'RENAMED', actor.id, { name });
    return ok(`Ticket renamed to **${name}**.`, 'Ticket Renamed');
  }

  async addNote(actor: GuildMember, ticket: Ticket, content: string): Promise<TicketResult> {
    if (!(await this.canManage(actor))) return fail('Only ticket staff can add internal notes.', 'Access Denied');
    const text = content.trim();
    if (!text) return fail('The note is empty.');
    await this.repo.addNote(ticket.id, ticket.guildId, actor.id, clip(text, 1500));
    await this.refreshReview(actor.guild, ticket);
    return ok('Internal note saved. It is visible to staff only.', 'Note Added');
  }

  /** Stores the optional structured demo details. Links are validated, never fetched. */
  async submitDetails(
    actor: GuildMember,
    ticket: Ticket,
    input: { artist: string; track: string; link: string; collaborators: string; notes: string },
  ): Promise<TicketResult & { ticket?: Ticket }> {
    if (!(await this.isParticipant(ticket, actor.id)) && !(await this.canManage(actor))) return fail('Only participants of this ticket can submit details.', 'Access Denied');
    if (ticket.closedAt) return fail('This ticket is closed.');
    const link = input.link.trim();
    if (link && !validateHttpsUrl(link)) return fail('The demo link must be a valid HTTPS link (SoundCloud, Google Drive, Dropbox, etc.).');
    const updated = await this.repo.update(ticket.id, {
      artistName: clip(input.artist.trim(), 100) || null,
      trackName: clip(input.track.trim(), 100) || null,
      collaborators: clip(input.collaborators.trim(), 200) || null,
      submissionNotes: clip(input.notes.trim(), 1000) || null,
      ...(link ? { demoLinks: mergeLinks(`${link}\n${ticket.demoLinks}`, []) } : {}),
    });
    if (!updated) return fail('The ticket no longer exists.');
    await this.repo.addEvent(ticket.id, ticket.guildId, 'DETAILS', actor.id);
    await this.refreshReview(actor.guild, updated);
    return { ok: true, message: 'Demo details saved.', title: 'Details Saved', ticket: updated };
  }

  detailsEmbed(ticket: Ticket) {
    return buildDetailsEmbed(ticket);
  }

  /** Records demo links and audio files posted by the artist (text only; nothing is downloaded). */
  async trackMessage(message: Message<true>): Promise<void> {
    if (message.author.bot || !this.channels.has(message.channelId)) return;
    const links = extractLinks(message.content);
    const audio = [...message.attachments.values()].filter((attachment) => isAudioAttachment(attachment.name, attachment.contentType)).length;
    if (links.length === 0 && audio === 0) return;
    await this.locks.run(`track:${message.channelId}`, async () => {
      const ticket = await this.byChannel(message.channelId);
      if (!ticket || ticket.closedAt || !(await this.isParticipant(ticket, message.author.id))) return;
      const updated = await this.repo.update(ticket.id, {
        demoLinks: mergeLinks(ticket.demoLinks, links),
        attachmentCount: ticket.attachmentCount + audio,
      });
      if (updated) await this.refreshReview(message.guild, updated);
    });
  }

  // ───────────────────────────── review message ─────────────────────────────

  private async postReview(guild: Guild, ticket: Ticket, settings: GuildSettingsData): Promise<void> {
    const channelId = await this.resources.id(guild.id, 'channel:demo-review');
    const channel = channelId ? guild.channels.cache.get(channelId) : undefined;
    if (!channel || channel.type !== ChannelType.GuildText) return;
    const view = buildReviewMessage({ ticket, channelUrl: this.channelUrl(ticket), number: formatTicketNumber(ticket.number, settings.tickets.numberPadding), noteCount: 0 });
    const arRole = settings.demoReview.mentionReviewers ? await this.access.roleId(guild.id, 'ar') : null;
    try {
      const message = await channel.send({ ...view, ...(arRole ? { content: `<@&${arRole}>`, allowedMentions: { roles: [arRole] } } : {}) });
      await this.repo.update(ticket.id, { reviewChannelId: channel.id, reviewMessageId: message.id });
    } catch (error) {
      this.logger.warn({ err: error, guildId: guild.id }, 'Demo review message could not be posted');
    }
  }

  /** Updates the existing #demo-review message in place. */
  async refreshReview(guild: Guild, ticket: Ticket): Promise<void> {
    const fresh = (await this.repo.findById(ticket.id)) ?? ticket;
    if (!fresh.reviewChannelId || !fresh.reviewMessageId) return;
    const channel = guild.channels.cache.get(fresh.reviewChannelId);
    if (!channel || channel.type !== ChannelType.GuildText) return;
    const message = await channel.messages.fetch(fresh.reviewMessageId).catch(() => null);
    if (!message) return;
    const notes = await this.repo.listNotes(fresh.id);
    await message
      .edit(buildReviewMessage({ ticket: fresh, channelUrl: this.channelUrl(fresh), number: await this.number(fresh), noteCount: notes.length }))
      .catch((error: unknown) => this.logger.debug({ err: error }, 'Review message refresh failed'));
  }

  // ───────────────────────────── closing ─────────────────────────────

  async close(actor: GuildMember, ticket: Ticket, reason: string | null): Promise<TicketResult> {
    if (!(await this.canClose(actor, ticket))) return fail('You do not have permission to close this ticket.', 'Access Denied');
    return this.locks.run(`ticket:${ticket.id}`, async () => {
      const guild = actor.guild;
      const settings = await this.settings.get(guild.id);
      const closed = await this.repo.close(ticket.id, { closedById: actor.id, closeReason: reason ? clip(reason, 500) : null });
      if (!closed) return fail('This ticket is already closed.');
      const channel = await this.channelOf(guild, closed);
      const number = formatTicketNumber(closed.number, settings.tickets.numberPadding);
      await this.repo.addEvent(closed.id, guild.id, 'CLOSED', actor.id, { reason });

      await this.applyOverwrites(guild, closed, 'closed').catch((error: unknown) => this.logger.warn({ err: error }, 'Ticket lock failed'));
      await channel
        ?.send({
          embeds: [
            brandEmbed(COLORS.primary, 'Tickets')
              .setTitle('Ticket Closed')
              .setDescription(`Closed by ${userMention(actor.id)}${reason ? `\n**Reason:** ${clip(reason, 500)}` : ''}`),
          ],
          allowedMentions: { parse: [] },
        })
        .catch(() => undefined);

      // The transcript must exist before the channel can be deleted.
      let transcript: { html: string; filename: string; count: number } | null = null;
      if (channel) {
        try {
          transcript = await this.createTranscript(guild, closed, channel, settings);
        } catch (error) {
          this.logger.error({ err: error, ticketId: closed.id }, 'Transcript generation failed');
        }
      }

      await this.logClosure(guild, closed, number, transcript);
      if (settings.tickets.notifyOwnerOnClose) await this.notifyOwner(guild, closed, number, reason);

      const remove = settings.tickets.archiveMode === 'delete' && transcript !== null;
      if (channel && remove) {
        this.channels.delete(channel.id);
        await this.repo.update(closed.id, { deletedAt: new Date() });
        setTimeout(() => {
          this.selfActions.register(guild.id, 'CHANNEL_DELETE', channel.id);
          channel.delete(`Ocean: ticket ${number} closed`).catch((error: unknown) => this.logger.warn({ err: error }, 'Ticket channel deletion failed'));
        }, DELETE_DELAY_MS).unref?.();
      } else if (channel) {
        await this.archive(guild, closed, channel);
      }
      await this.refreshReview(guild, closed);
      const note = settings.tickets.archiveMode === 'delete' && !transcript ? '\nThe channel was archived instead of deleted because the transcript could not be generated.' : '';
      return ok(`Ticket #${number} has been closed.${note}`, 'Ticket Closed');
    });
  }

  private async archive(guild: Guild, ticket: Ticket, channel: TextChannel): Promise<void> {
    try {
      await this.applyOverwrites(guild, ticket, 'archived');
      const category = await this.archiveCategory(guild);
      if (category && channel.parentId !== category.id && category.children.cache.size < CATEGORY_CHANNEL_LIMIT) {
        this.selfActions.register(guild.id, 'CHANNEL_UPDATE', channel.id);
        await channel.setParent(category.id, { lockPermissions: false, reason: 'Ocean: ticket archived' });
      }
      await this.repo.update(ticket.id, { archivedAt: new Date() });
    } catch (error) {
      this.logger.warn({ err: error, ticketId: ticket.id }, 'Ticket could not be archived');
    }
  }

  private async archiveCategory(guild: Guild): Promise<CategoryChannel | null> {
    const id = await this.resources.id(guild.id, ARCHIVE_CATEGORY.key);
    const stored = id ? guild.channels.cache.get(id) : undefined;
    if (stored?.type === ChannelType.GuildCategory) return stored;
    const settings = await this.settings.get(guild.id);
    const overwrites: OverwriteResolvable[] = [
      { id: guild.roles.everyone.id, type: OverwriteType.Role, deny: PermissionFlagsBits.ViewChannel },
      { id: botId(guild), type: OverwriteType.Member, allow: BOT_CHANNEL_ALLOW },
      ...(await this.staffRoles(guild, settings)).map((roleId) => ({ id: roleId, type: OverwriteType.Role, allow: PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ReadMessageHistory })),
    ];
    const category = await guild.channels.create({ name: ARCHIVE_CATEGORY.name, type: ChannelType.GuildCategory, permissionOverwrites: overwrites, reason: 'Ocean: ticket archive' });
    this.selfActions.register(guild.id, 'CHANNEL_CREATE', category.id);
    await this.resources.set(guild.id, ARCHIVE_CATEGORY.key, 'CATEGORY', category.id);
    return category;
  }

  private async notifyOwner(guild: Guild, ticket: Ticket, number: string, reason: string | null): Promise<void> {
    const owner = await guild.members.fetch(ticket.ownerId).catch(() => null);
    await owner
      ?.send({
        embeds: [
          brandEmbed(COLORS.primary, 'Demo Submissions')
            .setTitle('Ticket Closed')
            .setDescription(`Your ticket **#${number}** in **${guild.name}** has been closed.${reason ? `\n**Reason:** ${clip(reason, 500)}` : ''}\n\nThank you for your submission.`),
        ],
      })
      .catch(() => undefined);
  }

  private async logClosure(guild: Guild, ticket: Ticket, number: string, transcript: { html: string; filename: string; count: number } | null): Promise<void> {
    const embed = brandEmbed(COLORS.primary, 'Tickets')
      .setTitle('Ticket Closed')
      .addFields(
        { name: 'Ticket ID', value: `#${number}`, inline: true },
        { name: 'Ticket owner', value: userMention(ticket.ownerId), inline: true },
        { name: 'Assigned staff', value: ticket.claimedById ? userMention(ticket.claimedById) : 'Unassigned', inline: true },
        { name: 'Opened at', value: discordTimestamp(ticket.openedAt), inline: true },
        { name: 'Closed at', value: ticket.closedAt ? discordTimestamp(ticket.closedAt) : '—', inline: true },
        { name: 'Closed by', value: userMention(ticket.closedById), inline: true },
        { name: 'Closing reason', value: clip(ticket.closeReason ?? 'No reason provided', 1024) },
        { name: 'Final status', value: isFinal(ticket.status) ? STATUS_LABELS[ticket.status as TicketStatus] : statusLabel({ ...ticket, closedAt: null }), inline: true },
        { name: 'Transcript', value: transcript ? `${transcript.filename} (${transcript.count} messages)` : 'Not available', inline: true },
      );
    const channelId = await this.logChannels.getChannelId(guild.id, 'TICKET');
    const channel = channelId ? guild.channels.cache.get(channelId) : undefined;
    if (!channel?.isTextBased() || !('send' in channel)) return;
    await channel
      .send({
        embeds: [embed],
        files: transcript ? [new AttachmentBuilder(Buffer.from(transcript.html, 'utf8'), { name: transcript.filename })] : [],
        allowedMentions: { parse: [] },
      })
      .catch((error: unknown) => this.logger.warn({ err: error, guildId: guild.id }, 'Ticket log could not be sent'));
  }

  // ───────────────────────────── transcripts ─────────────────────────────

  async fetchMessages(channel: TextChannel, max: number): Promise<TranscriptMessage[]> {
    const collected: TranscriptMessage[] = [];
    let before: string | undefined;
    while (collected.length < max) {
      const batch = await channel.messages.fetch({ limit: Math.min(100, max - collected.length), ...(before ? { before } : {}) });
      if (batch.size === 0) break;
      for (const message of batch.values()) collected.push(toTranscriptMessage(message));
      before = batch.last()?.id;
      if (batch.size < 100) break;
    }
    return collected.reverse();
  }

  async createTranscript(guild: Guild, ticket: Ticket, channel: TextChannel, settings?: GuildSettingsData): Promise<{ html: string; filename: string; count: number }> {
    const config = settings ?? (await this.settings.get(guild.id));
    const number = formatTicketNumber(ticket.number, config.tickets.numberPadding);
    const messages = await this.fetchMessages(channel, config.tickets.maxTranscriptMessages);
    const owner = await guild.client.users.fetch(ticket.ownerId).catch(() => null);
    const claimed = ticket.claimedById ? await guild.client.users.fetch(ticket.claimedById).catch(() => null) : null;
    const closer = ticket.closedById ? await guild.client.users.fetch(ticket.closedById).catch(() => null) : null;
    const html = renderTranscript(
      {
        guildName: guild.name,
        ticketNumber: number,
        channelName: channel.name,
        ownerTag: owner?.tag ?? ticket.ownerId,
        ownerId: ticket.ownerId,
        status: statusLabel(ticket),
        openedAt: ticket.openedAt,
        closedAt: ticket.closedAt,
        closedBy: closer?.tag ?? ticket.closedById,
        closeReason: ticket.closeReason,
        claimedBy: claimed?.tag ?? ticket.claimedById,
        generatedAt: new Date(),
      },
      messages,
    );
    const filename = transcriptFilename(number);
    const retention = config.tickets.transcriptRetentionDays;
    await this.repo.saveTranscript({
      ticketId: ticket.id,
      guildId: guild.id,
      filename,
      html,
      messageCount: messages.length,
      expiresAt: retention > 0 ? new Date(Date.now() + retention * 86_400_000) : null,
    });
    return { html, filename, count: messages.length };
  }

  latestTranscript(ticketId: string) {
    return this.repo.latestTranscript(ticketId);
  }

  // ───────────────────────────── reopening ─────────────────────────────

  async reopen(actor: GuildMember, ticket: Ticket): Promise<TicketResult> {
    if (!(await this.canManage(actor))) return fail('Only ticket staff can reopen tickets.', 'Access Denied');
    return this.locks.run(`ticket:${ticket.id}`, async () => {
      const guild = actor.guild;
      const channel = await this.channelOf(guild, ticket);
      if (!channel) return fail('The ticket channel no longer exists, so it cannot be reopened.');
      const reopened = await this.repo.reopen(ticket.id);
      if (!reopened) return fail('This ticket is not closed.');
      try {
        await this.applyOverwrites(guild, reopened, 'open');
        const parent = await this.ticketCategory(guild);
        if (parent && channel.parentId !== parent.id) {
          this.selfActions.register(guild.id, 'CHANNEL_UPDATE', channel.id);
          await channel.setParent(parent.id, { lockPermissions: false, reason: 'Ocean: ticket reopened' });
        }
      } catch (error) {
        this.logger.warn({ err: error, ticketId: ticket.id }, 'Reopened ticket permissions failed');
      }
      this.channels.set(channel.id, reopened.id);
      await this.repo.addEvent(reopened.id, guild.id, 'REOPENED', actor.id);
      const number = await this.number(reopened);
      await channel
        .send({
          content: userMention(reopened.ownerId),
          embeds: [brandEmbed(COLORS.primary, 'Tickets').setTitle('Ticket Reopened').setDescription(`Reopened by ${userMention(actor.id)}.`)],
          allowedMentions: { users: [reopened.ownerId] },
        })
        .catch(() => undefined);
      this.dispatcher.enqueue(
        guild.id,
        'TICKET',
        brandEmbed(COLORS.primary, 'Tickets').setTitle('Ticket Reopened').setDescription(`**Ticket:** <#${channel.id}> (#${number})\n**By:** ${userMention(actor.id)}`),
      );
      await this.refreshReview(guild, reopened);
      return ok(`Ticket #${number} has been reopened.`, 'Ticket Reopened');
    });
  }

  // ───────────────────────────── recovery ─────────────────────────────

  /** Rebuilds the channel index after a restart and closes tickets whose channels vanished. */
  async reconcile(guild: Guild): Promise<{ active: number; repaired: number }> {
    let active = 0;
    let repaired = 0;
    for (const ticket of await this.repo.listWithChannels(guild.id)) {
      const channel = await this.channelOf(guild, ticket);
      if (channel) {
        this.channels.set(channel.id, ticket.id);
        active++;
        continue;
      }
      await this.markChannelGone(guild, ticket);
      repaired++;
    }
    return { active, repaired };
  }

  async handleChannelDeleted(guild: Guild, channelId: string): Promise<void> {
    if (!this.channels.has(channelId)) return;
    this.channels.delete(channelId);
    const ticket = await this.repo.findByChannel(channelId);
    if (ticket && !ticket.deletedAt) await this.markChannelGone(guild, ticket);
  }

  private async markChannelGone(guild: Guild, ticket: Ticket): Promise<void> {
    if (!ticket.closedAt) {
      await this.repo.close(ticket.id, { closedById: guild.client.user.id, closeReason: 'The ticket channel was deleted' });
      await this.repo.addEvent(ticket.id, guild.id, 'CHANNEL_DELETED', null);
    }
    await this.repo.update(ticket.id, { deletedAt: new Date() });
    if (ticket.channelId) this.channels.delete(ticket.channelId);
    await this.refreshReview(guild, ticket).catch(() => undefined);
  }

  async purgeTranscripts(): Promise<number> {
    try {
      return await this.repo.purgeExpiredTranscripts(new Date());
    } catch (error) {
      this.logger.warn({ err: error }, 'Transcript retention cleanup failed');
      return 0;
    }
  }

  isUnknown(error: unknown): boolean {
    return isUnknownResource(error);
  }
}

function isFinal(status: string): boolean {
  return status === 'ACCEPTED' || status === 'REJECTED' || status === 'CHANGES_REQUESTED' || status === 'UNDER_REVIEW' || status === 'AWAITING_RESPONSE' || status === 'NEW';
}
