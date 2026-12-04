import { PermissionFlagsBits, type Guild, type GuildMember, type VoiceBasedChannel } from 'discord.js';
import { COLORS, MAX_ROOM_OVERWRITES, MAX_VOICE_USER_LIMIT, TEMP_VOICE_CREATOR_NAME } from '../../config/constants';
import { isBotOwner } from '../../config/owners';
import type { TempVoiceRepository, TempVoiceRoom } from '../../database/repositories/types';
import { BoundedTtlMap } from '../../utils/collections';
import { describeError } from '../../utils/discordErrors';
import { channelMention, userMention } from '../../utils/format';
import type { Logger } from '../../utils/logger';
import { brandEmbed } from '../logging/embeds';
import { validateCustomRoomName } from './roomNaming';
import type { TempVoiceService, VoiceLogSink } from './TempVoiceService';

export interface RoomActionResult {
  ok: boolean;
  message: string;
}

export interface RoomContext {
  room: TempVoiceRoom;
  channel: VoiceBasedChannel;
  actor: GuildMember;
  /** True when the actor manages the room through the administrator override. */
  viaAdmin: boolean;
}

const RENAME_WINDOW_MS = 10 * 60 * 1000;
const RENAME_MAX = 2;

/** Server staff who may manage any temp room (override). */
export function isRoomAdmin(member: GuildMember): boolean {
  return member.permissions.has(PermissionFlagsBits.ManageChannels);
}

/** Members a room owner may not disconnect or block: server staff with voice moderation rights. */
function isProtectedStaff(member: GuildMember): boolean {
  return member.permissions.has(PermissionFlagsBits.Administrator) || member.permissions.has(PermissionFlagsBits.MoveMembers);
}

const fail = (message: string): RoomActionResult => ({ ok: false, message });
const done = (message: string): RoomActionResult => ({ ok: true, message });

/**
 * Room management operations shared by slash commands and the control panel.
 * Every operation re-validates authorization; nothing here touches server-wide
 * permissions or membership — `/voice kick` only disconnects from voice.
 */
export class RoomManager {
  private readonly renames = new BoundedTtlMap<string, number[]>(10_000, RENAME_WINDOW_MS);
  private logSink: VoiceLogSink | null = null;

  constructor(
    private readonly service: TempVoiceService,
    private readonly repo: TempVoiceRepository,
    private readonly logger: Logger,
  ) {}

  setLogSink(sink: VoiceLogSink): void {
    this.logSink = sink;
  }

  private log(guildId: string, actorId: string, channelId: string, action: string): void {
    this.logSink?.(
      guildId,
      brandEmbed(COLORS.primary).setTitle('Voice Channel Action').setDescription(`${userMention(actorId)} • ${channelMention(channelId)}\n${action}`),
    );
  }

  /**
   * Resolves the room an actor may manage. With an explicit channel id (panel
   * buttons) that exact room is checked; otherwise the room the actor is in,
   * falling back to the room they own.
   */
  resolve(actor: GuildMember, channelId?: string): RoomContext | RoomActionResult {
    const guild = actor.guild;
    const admin = isRoomAdmin(actor);
    const contextFor = (room: TempVoiceRoom | undefined): RoomContext | null => {
      if (!room || room.guildId !== guild.id) return null;
      const channel = this.service.voiceChannel(guild, room.channelId);
      if (!channel) return null;
      return { room, channel, actor, viaAdmin: room.ownerId !== actor.id };
    };

    if (channelId) {
      const context = contextFor(this.service.getRoom(channelId));
      if (!context) return fail('This voice channel no longer exists.');
      if (context.room.ownerId !== actor.id && !admin) return fail('You do not own this voice channel. Only the owner can manage it.');
      return context;
    }

    const current = contextFor(this.service.getRoom(actor.voice.channelId));
    if (current && (current.room.ownerId === actor.id || admin)) return current;

    for (const room of this.service.roomsOwnedBy(guild.id, actor.id)) {
      const owned = contextFor(room);
      if (owned) return owned;
    }
    if (current) return fail('You do not own this voice channel. Only the owner can manage it.');
    return fail(`You do not have a temporary voice channel to manage. Join **${TEMP_VOICE_CREATOR_NAME}** to create one.`);
  }

  /** The room the actor owns, ignoring the administrator override (used by `/voice pull` and `.pull`). */
  resolveOwned(actor: GuildMember): RoomContext | RoomActionResult {
    for (const room of this.service.roomsOwnedBy(actor.guild.id, actor.id)) {
      const channel = this.service.voiceChannel(actor.guild, room.channelId);
      if (channel) return { room, channel, actor, viaAdmin: false };
    }
    return fail(`You need your own temporary voice channel to pull members. Join **${TEMP_VOICE_CREATOR_NAME}** to create one.`);
  }

  static isContext(value: RoomContext | RoomActionResult): value is RoomContext {
    return 'room' in value;
  }

  private botCan(channel: VoiceBasedChannel, flag: bigint): boolean {
    const me = channel.guild.members.me;
    return Boolean(me && channel.permissionsFor(me)?.has(flag));
  }

  private async setFlags(ctx: RoomContext, data: { locked?: boolean; hidden?: boolean }, success: string, logText: string) {
    if (!this.botCan(ctx.channel, PermissionFlagsBits.ManageRoles) && !this.botCan(ctx.channel, PermissionFlagsBits.Administrator)) {
      return fail('Ocean is missing the **Manage Permissions** permission in this channel.');
    }
    const previous = { locked: ctx.room.locked, hidden: ctx.room.hidden };
    const updated = await this.service.updateRoom(ctx.channel.id, data);
    if (!updated) return fail('The voice channel record was not found.');
    try {
      await this.service.applyPermissions(ctx.channel.guild, ctx.channel.id);
    } catch (error) {
      await this.service.updateRoom(ctx.channel.id, previous);
      this.logger.warn({ err: error, channelId: ctx.channel.id }, 'Could not apply room permissions');
      return fail(`Could not update channel permissions: ${describeError(error)}`);
    }
    this.log(ctx.channel.guild.id, ctx.actor.id, ctx.channel.id, logText);
    return done(success);
  }

  lock(ctx: RoomContext) {
    if (ctx.room.locked) return Promise.resolve(fail('The channel is already locked.'));
    return this.setFlags(ctx, { locked: true }, 'Channel locked. New members cannot join; members already inside can stay.', 'Channel locked');
  }

  unlock(ctx: RoomContext) {
    if (!ctx.room.locked) return Promise.resolve(fail('The channel is already unlocked.'));
    return this.setFlags(ctx, { locked: false }, 'Channel unlocked.', 'Channel unlocked');
  }

  hide(ctx: RoomContext) {
    if (ctx.room.hidden) return Promise.resolve(fail('The channel is already hidden.'));
    return this.setFlags(ctx, { hidden: true }, 'Channel hidden. Regular members can no longer see it.', 'Channel hidden');
  }

  show(ctx: RoomContext) {
    if (!ctx.room.hidden) return Promise.resolve(fail('The channel is already visible.'));
    return this.setFlags(ctx, { hidden: false }, 'Channel is visible again.', 'Channel shown');
  }

  /** Disconnects a member from the room's voice channel. Never kicks from the server. */
  async disconnect(ctx: RoomContext, target: GuildMember): Promise<RoomActionResult> {
    if (target.id === ctx.actor.id) return fail('You cannot kick yourself from the channel.');
    if (target.id === ctx.channel.client.user.id) return fail('Ocean cannot be kicked from the channel.');
    if (isBotOwner(target.id)) return fail('I cannot kick my owner from the channel.');
    if (target.voice.channelId !== ctx.channel.id) return fail(`${userMention(target.id)} is not in this channel.`);
    if (target.id === ctx.room.ownerId && !ctx.viaAdmin) return fail('The channel owner cannot be kicked.');
    if (isProtectedStaff(target) && !isRoomAdmin(ctx.actor)) return fail('Server staff cannot be kicked from the channel.');
    if (!this.botCan(ctx.channel, PermissionFlagsBits.MoveMembers)) {
      return fail('Ocean is missing the **Move Members** permission in this channel, so the member could not be kicked.');
    }
    try {
      await target.voice.disconnect(`Ocean: kicked from the channel by ${ctx.actor.user.tag}`);
    } catch (error) {
      return fail(`Could not kick the member from the channel: ${describeError(error)}`);
    }
    this.log(ctx.channel.guild.id, ctx.actor.id, ctx.channel.id, `${userMention(target.id)} was kicked from the voice channel`);
    return done(`${userMention(target.id)} was kicked from the voice channel. (They were not removed from the server.)`);
  }

  /**
   * Moves a member who is in another voice channel into the room. Works while the
   * room is locked: the bot grants a one-time entry pass before the move. Only the
   * room owner may pull members in, never through the administrator override.
   */
  async pull(ctx: RoomContext, target: GuildMember): Promise<RoomActionResult> {
    if (ctx.viaAdmin || ctx.room.ownerId !== ctx.actor.id) return fail('Only the channel owner can pull members in.');
    if (target.id === ctx.actor.id) return fail('You cannot pull yourself into your channel.');
    if (target.id === ctx.channel.client.user.id) return fail('Ocean cannot be pulled into a channel.');
    if (target.voice.channelId === ctx.channel.id) return fail(`${userMention(target.id)} is already in your channel.`);
    if (!target.voice.channelId) {
      return fail(`${userMention(target.id)} is not in a voice channel. Discord only allows moving members who are connected to voice.`);
    }
    const restrictions = await this.repo.listRestrictions(ctx.room.id);
    if (restrictions.some((entry) => entry.userId === target.id)) return fail(`${userMention(target.id)} is blocked from this channel. Unblock them first.`);
    if (ctx.channel.userLimit > 0 && this.service.humanCount(ctx.channel) >= ctx.channel.userLimit && !target.user.bot) {
      return fail(`The channel is full (${ctx.channel.userLimit} members). Raise the limit first.`);
    }
    if (!this.botCan(ctx.channel, PermissionFlagsBits.MoveMembers)) {
      return fail('Ocean is missing the **Move Members** permission in this channel, so the member could not be pulled in.');
    }
    this.service.grantEntryPass(ctx.channel.id, target.id);
    try {
      await target.voice.setChannel(ctx.channel, `Ocean: pulled into the channel by ${ctx.actor.user.tag}`);
    } catch (error) {
      this.service.revokeEntryPass(ctx.channel.id, target.id);
      return fail(`Could not pull the member into the channel: ${describeError(error)}`);
    }
    this.log(ctx.channel.guild.id, ctx.actor.id, ctx.channel.id, `${userMention(target.id)} was pulled into the channel`);
    return done(`${userMention(target.id)} was pulled into your channel.`);
  }

  async rename(ctx: RoomContext, rawName: string): Promise<RoomActionResult> {
    const validation = validateCustomRoomName(rawName);
    if (!validation.ok) return fail(validation.reason);
    if (validation.name === ctx.channel.name) return fail('The channel already has this name.');
    if (!this.botCan(ctx.channel, PermissionFlagsBits.ManageChannels)) return fail('Ocean is missing the **Manage Channels** permission in this channel.');

    const now = Date.now();
    const history = (this.renames.get(ctx.channel.id) ?? []).filter((at) => now - at < RENAME_WINDOW_MS);
    if (history.length >= RENAME_MAX) {
      const waitSec = Math.ceil((RENAME_WINDOW_MS - (now - (history[0] ?? now))) / 1000);
      const waitMin = Math.ceil(waitSec / 60);
      return fail(`Discord limit: a channel can be renamed at most ${RENAME_MAX} times every 10 minutes. Try again in ${waitMin} minute${waitMin === 1 ? '' : 's'}.`);
    }
    history.push(now);
    this.renames.set(ctx.channel.id, history);
    try {
      await ctx.channel.setName(validation.name, `Ocean: renamed by ${ctx.actor.user.tag}`);
    } catch (error) {
      return fail(`Could not rename the channel: ${describeError(error)}`);
    }
    await this.service.updateRoom(ctx.channel.id, { name: validation.name });
    this.log(ctx.channel.guild.id, ctx.actor.id, ctx.channel.id, `Channel renamed to **${validation.name}**`);
    return done(`Channel renamed to **${validation.name}**.`);
  }

  async setLimit(ctx: RoomContext, limit: number): Promise<RoomActionResult> {
    if (!Number.isInteger(limit) || limit < 0 || limit > MAX_VOICE_USER_LIMIT) {
      return fail(`The user limit must be between 0 and ${MAX_VOICE_USER_LIMIT} (0 = unlimited).`);
    }
    if (!this.botCan(ctx.channel, PermissionFlagsBits.ManageChannels)) return fail('Ocean is missing the **Manage Channels** permission in this channel.');
    try {
      await ctx.channel.setUserLimit(limit, `Ocean: ${ctx.actor.user.tag}`);
    } catch (error) {
      return fail(`Could not change the limit: ${describeError(error)}`);
    }
    await this.service.updateRoom(ctx.channel.id, { userLimit: limit });
    const text = limit === 0 ? 'User limit removed.' : `User limit set to **${limit}**.`;
    this.log(ctx.channel.guild.id, ctx.actor.id, ctx.channel.id, text);
    return done(text);
  }

  async block(ctx: RoomContext, target: GuildMember): Promise<RoomActionResult> {
    if (target.id === ctx.actor.id) return fail('You cannot block yourself.');
    if (target.id === ctx.room.ownerId) return fail('The channel owner cannot be blocked.');
    if (isBotOwner(target.id)) return fail('I cannot block my owner.');
    if (target.user.bot) return fail('Bots cannot be blocked.');
    if (isProtectedStaff(target)) return fail('Server staff are not affected by channel blocks.');
    if ((await this.service.projectedOverwriteCount(ctx.channel.guild, ctx.room, ctx.channel, target.id)) > MAX_ROOM_OVERWRITES) {
      return fail('This channel has reached its permission limit. Remove some blocks or permits first.');
    }
    const added = await this.repo.addRestriction(ctx.room.id, target.id, ctx.actor.id);
    if (!added) return fail(`${userMention(target.id)} is already blocked.`);
    await this.repo.removeAllowed(ctx.room.id, target.id);
    const applied = await this.applyOrRollback(ctx, () => this.repo.removeRestriction(ctx.room.id, target.id));
    if (!applied.ok) return applied;
    if (target.voice.channelId === ctx.channel.id && this.botCan(ctx.channel, PermissionFlagsBits.MoveMembers)) {
      await target.voice.disconnect('Ocean: blocked from the channel').catch(() => undefined);
    }
    this.log(ctx.channel.guild.id, ctx.actor.id, ctx.channel.id, `${userMention(target.id)} was blocked from the channel`);
    return done(`${userMention(target.id)} can no longer join this channel. (This only applies to this channel; it is not a server ban.)`);
  }

  async unblock(ctx: RoomContext, target: GuildMember): Promise<RoomActionResult> {
    const removed = await this.repo.removeRestriction(ctx.room.id, target.id);
    if (!removed) return fail(`${userMention(target.id)} is not blocked from this channel.`);
    const applied = await this.applyOrRollback(ctx, async () => {
      await this.repo.addRestriction(ctx.room.id, target.id, ctx.actor.id);
    });
    if (!applied.ok) return applied;
    this.log(ctx.channel.guild.id, ctx.actor.id, ctx.channel.id, `${userMention(target.id)} was unblocked`);
    return done(`${userMention(target.id)} was unblocked from this channel.`);
  }

  async allow(ctx: RoomContext, target: GuildMember): Promise<RoomActionResult> {
    if (target.id === ctx.room.ownerId) return fail('The channel owner already has full access.');
    if (target.user.bot) return fail('Bots cannot be given a channel permit.');
    if ((await this.service.projectedOverwriteCount(ctx.channel.guild, ctx.room, ctx.channel, target.id)) > MAX_ROOM_OVERWRITES) {
      return fail('This channel has reached its permission limit. Remove some blocks or permits first.');
    }
    const added = await this.repo.addAllowed(ctx.room.id, target.id, ctx.actor.id);
    if (!added) return fail(`${userMention(target.id)} already has a permit.`);
    const wasBlocked = await this.repo.removeRestriction(ctx.room.id, target.id);
    const applied = await this.applyOrRollback(ctx, async () => {
      await this.repo.removeAllowed(ctx.room.id, target.id);
      if (wasBlocked) await this.repo.addRestriction(ctx.room.id, target.id, ctx.actor.id);
    });
    if (!applied.ok) return applied;
    this.log(ctx.channel.guild.id, ctx.actor.id, ctx.channel.id, `${userMention(target.id)} was given a permit`);
    return done(`${userMention(target.id)} can now join even while the channel is locked or hidden.`);
  }

  async disallow(ctx: RoomContext, target: GuildMember): Promise<RoomActionResult> {
    const removed = await this.repo.removeAllowed(ctx.room.id, target.id);
    if (!removed) return fail(`${userMention(target.id)} does not have a permit.`);
    const applied = await this.applyOrRollback(ctx, async () => {
      await this.repo.addAllowed(ctx.room.id, target.id, ctx.actor.id);
    });
    if (!applied.ok) return applied;
    this.log(ctx.channel.guild.id, ctx.actor.id, ctx.channel.id, `Permit removed for ${userMention(target.id)}`);
    return done(`The permit for ${userMention(target.id)} was removed.`);
  }

  private async applyOrRollback(ctx: RoomContext, rollback: () => Promise<unknown>): Promise<RoomActionResult> {
    try {
      await this.service.applyPermissions(ctx.channel.guild, ctx.channel.id);
      return done('');
    } catch (error) {
      await rollback().catch(() => undefined);
      this.logger.warn({ err: error, channelId: ctx.channel.id }, 'Could not apply room permissions');
      return fail(`Could not update channel permissions: ${describeError(error)}`);
    }
  }

  async transfer(ctx: RoomContext, target: GuildMember): Promise<RoomActionResult> {
    if (target.user.bot) return fail('Ownership cannot be transferred to a bot.');
    if (target.id === ctx.room.ownerId) return fail(`${userMention(target.id)} already owns this channel.`);
    if (target.voice.channelId !== ctx.channel.id) return fail('The new owner must be in the channel.');
    const result = await this.service.transferOwnership(ctx.channel.guild, ctx.channel.id, target.id, {
      expectedOwnerId: ctx.room.ownerId,
      actorId: ctx.actor.id,
    });
    if (result.ok) return done(`Channel ownership was transferred to ${userMention(target.id)}.`);
    return fail(RoomManager.transferFailure(result.reason));
  }

  private static transferFailure(reason: string | undefined): string {
    switch (reason) {
      case 'OWNER_CHANGED':
        return 'Channel ownership changed in the meantime. Please try again.';
      case 'NOT_IN_ROOM':
        return 'The new owner must be in the channel.';
      default:
        return 'The voice channel was not found.';
    }
  }

  /**
   * Lets a member take over the temp room they are in once its owner has left
   * the channel. Ownership moves through the same guarded transfer as /voice transfer.
   */
  async claim(actor: GuildMember): Promise<RoomActionResult> {
    const room = this.service.getRoom(actor.voice.channelId);
    const channel = room && room.guildId === actor.guild.id ? this.service.voiceChannel(actor.guild, room.channelId) : null;
    if (!room || !channel) return fail('You are not in a temporary voice channel.');
    if (room.ownerId === actor.id) return fail('You already own this channel.');
    if (actor.user.bot) return fail('Ownership cannot be transferred to a bot.');
    if (channel.members.has(room.ownerId)) return fail('The owner is still in the channel.');
    const result = await this.service.transferOwnership(actor.guild, channel.id, actor.id, {
      expectedOwnerId: room.ownerId,
      actorId: actor.id,
    });
    if (!result.ok) return fail(RoomManager.transferFailure(result.reason));
    this.log(actor.guild.id, actor.id, channel.id, `${userMention(actor.id)} claimed the channel`);
    return done(`You now own ${channelMention(channel.id)}.`);
  }

  async close(ctx: RoomContext): Promise<RoomActionResult> {
    const deleted = await this.service.deleteRoom(ctx.channel.guild, ctx.channel.id, {
      reason: ctx.viaAdmin ? 'admin' : 'owner',
      actorId: ctx.actor.id,
    });
    return deleted ? done('Channel closed.') : fail('The channel could not be closed. Check that Ocean has the **Manage Channels** permission.');
  }

  /** Room details for /voice info and the control panel. */
  async details(guild: Guild, room: TempVoiceRoom, channel: VoiceBasedChannel) {
    const [restrictions, allowed] = await Promise.all([this.repo.listRestrictions(room.id), this.repo.listAllowed(room.id)]);
    return {
      memberCount: this.service.humanCount(channel),
      userLimit: channel.userLimit,
      blocked: restrictions.map((entry) => entry.userId),
      allowed: allowed.map((entry) => entry.userId),
      guildId: guild.id,
    };
  }
}
