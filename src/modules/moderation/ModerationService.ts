import {
  PermissionFlagsBits,
  RESTJSONErrorCodes,
  type EmbedBuilder,
  type Guild,
  type GuildMember,
  type NewsChannel,
  type TextChannel,
  type User,
} from 'discord.js';
import { COLORS } from '../../config/constants';
import { isBotOwner } from '../../config/owners';
import { describeError, discordErrorCode } from '../../utils/discordErrors';
import { clip, formatDuration, userLabel, userMention } from '../../utils/format';
import type { Logger } from '../../utils/logger';
import type { SecurityEventProcessor } from '../guard/SecurityEventProcessor';
import { brandEmbed } from '../logging/embeds';
import type { SelfActionRegistry } from '../../services/SelfActionRegistry';

export type ModerationAction = 'BAN' | 'KICK' | 'UNBAN';

export interface ModerationResult {
  ok: boolean;
  message: string;
  /** The action was stopped because Guard sanctioned the moderator. */
  blockedByGuard?: boolean;
  /** Unban only: the user was not banned. */
  notBanned?: boolean;
}

interface ActionSpec {
  permission: bigint;
  permissionLabel: string;
  module: 'MEMBER_BAN' | 'MEMBER_KICK';
  /** Completes "You cannot ___ ..." */
  verb: string;
  past: string;
}

const ACTIONS: Record<Exclude<ModerationAction, 'UNBAN'>, ActionSpec> = {
  BAN: { permission: PermissionFlagsBits.BanMembers, permissionLabel: 'Ban Members', module: 'MEMBER_BAN', verb: 'ban', past: 'was banned from the server' },
  KICK: { permission: PermissionFlagsBits.KickMembers, permissionLabel: 'Kick Members', module: 'MEMBER_KICK', verb: 'kick', past: 'was kicked from the server' },
};

const ENFORCED = new Set(['ROLES_STRIPPED', 'PARTIAL', 'FAILED', 'ESCALATED']);

/** Role position alone grants nothing; the permission itself must be enabled on Ocean's role. */
const botPermissionHint = (label: string, channel = false): string =>
  `Ocean is missing the **${label}** permission${channel ? ' in this channel' : ''}.
` +
  `A high role position is not enough; the permission itself must be enabled: **Server Settings → Roles → Ocean → ${label}**` +
  `${channel ? ', and make sure it is not denied for Ocean in the channel permissions' : ''}, or re-invite the bot with the current invite link.`;

const fail = (message: string, blockedByGuard = false): ModerationResult => ({ ok: false, message, blockedByGuard });

export type NukeableChannel = TextChannel | NewsChannel;

export interface NukeRequest {
  guild: Guild;
  moderator: GuildMember;
  channel: NukeableChannel;
  reason: string | null;
  invocationId: string;
}

export interface NukeResult extends ModerationResult {
  channel?: NukeableChannel;
}

type ModerationLogKind = 'MEMBER' | 'CHANNEL';

export interface ModerationRequest {
  action: ModerationAction;
  guild: Guild;
  moderator: GuildMember;
  targetId: string;
  reason: string | null;
  /** Unique per invocation (message id), used for Guard deduplication. */
  invocationId: string;
  /** Ban only: how many seconds of the user's recent messages to delete (0–604800). */
  deleteMessageSeconds?: number;
  /** How the moderator invoked it, as typed (`/ban`, `.permaban`). Shown in logs and Guard reports. */
  command?: string;
}

function deletionWindow(seconds: number): string {
  const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`;
  if (seconds % 86_400 === 0) return `Last ${plural(seconds / 86_400, 'day')}`;
  if (seconds % 3_600 === 0) return `Last ${plural(seconds / 3_600, 'hour')}`;
  return `Last ${formatDuration(seconds)}`;
}

/**
 * Server bans and kicks issued through Ocean. Enforces Discord's hierarchy
 * rules for both the moderator and the bot, and feeds every action into Guard
 * attributed to the moderator, so bot-proxied mass bans are still detected.
 */
export type CaseRecorder = (input: {
  guildId: string;
  action: string;
  targetId: string;
  targetTag: string | null;
  moderatorId: string;
  reason: string | null;
}) => Promise<{ caseNumber: number } | null>;

export class ModerationService {
  private logSink: ((guildId: string, embed: EmbedBuilder, kind: ModerationLogKind) => void) | null = null;
  private caseRecorder: CaseRecorder | null = null;

  constructor(
    private readonly processor: SecurityEventProcessor,
    private readonly logger: Logger,
    private readonly selfActions?: SelfActionRegistry,
  ) {}

  setLogSink(sink: (guildId: string, embed: EmbedBuilder, kind: ModerationLogKind) => void): void {
    this.logSink = sink;
  }

  /** Stores each completed action as a numbered moderation case. */
  setCaseRecorder(recorder: CaseRecorder): void {
    this.caseRecorder = recorder;
  }

  private async recordCase(input: Parameters<CaseRecorder>[0]): Promise<string> {
    const recorded = await this.caseRecorder?.(input).catch(() => null);
    return recorded ? `
**Case:** #${recorded.caseNumber}` : '';
  }

  async execute(request: ModerationRequest): Promise<ModerationResult> {
    const { action, guild, moderator, targetId } = request;
    if (action === 'UNBAN') return this.unban(request);
    const spec = ACTIONS[action];
    // Checked first, so the answer is the same whoever asks and whatever permissions they have.
    if (isBotOwner(targetId)) return fail(action === 'BAN' ? 'I cannot ban my owner.' : 'I cannot kick my owner.');
    const me = guild.members.me;

    if (!moderator.permissions.has(spec.permission)) return fail(`You need the **${spec.permissionLabel}** permission to use this command.`);
    if (!me?.permissions.has(spec.permission)) return fail(botPermissionHint(spec.permissionLabel));
    if (targetId === moderator.id) return fail(`You cannot ${spec.verb} yourself.`);
    if (targetId === guild.ownerId) return fail(`You cannot ${spec.verb} the server owner.`);
    if (targetId === me.id) return fail(`You cannot ${spec.verb} Ocean with this command.`);

    const target = guild.members.cache.get(targetId) ?? (await guild.members.fetch(targetId).catch(() => null));
    if (!target && action === 'KICK') return fail('This user is not in the server.');
    // Banning by id: make sure the account exists before it counts towards Guard thresholds.
    let user: User | null = target?.user ?? null;
    if (!user) {
      try {
        user = await guild.client.users.fetch(targetId);
      } catch (error) {
        if (discordErrorCode(error) === RESTJSONErrorCodes.UnknownUser) return fail(`No Discord user was found with the ID \`${targetId}\`.`);
      }
    }
    if (target) {
      const isOwner = moderator.id === guild.ownerId;
      if (!isOwner && target.permissions.has(PermissionFlagsBits.Administrator)) {
        return fail('You cannot moderate a server administrator.');
      }
      if (!isOwner && target.roles.highest.position >= moderator.roles.highest.position) {
        return fail(`${userMention(target.id)} has a role equal to or higher than yours; you cannot ${spec.verb} them.`);
      }
      if (target.roles.highest.position >= me.roles.highest.position) {
        return fail(`${userMention(target.id)} has a role equal to or higher than Ocean's role. Move the Ocean role higher.`);
      }
    }

    // Guard first: if this action completes a mass-ban/kick burst, stop it.
    const reasonText = request.reason?.trim() || null;
    const guard = await this.processor
      .processCommandAction(guild, {
        module: spec.module,
        command: request.command ?? (action === 'BAN' ? '/ban' : '/kick'),
        executorId: moderator.id,
        targetId,
        targetName: user?.tag ?? null,
        reason: reasonText,
        dedupeId: `cmd:${request.invocationId}`,
      })
      .catch((error: unknown) => {
        this.logger.error({ err: error, guildId: guild.id }, 'Auto Guard could not evaluate the moderation action');
        return null;
      });
    const sanctioned = guard?.outcome && !guard.outcome.duplicate && ENFORCED.has(guard.outcome.action);
    if (sanctioned || !moderator.permissions.has(spec.permission)) {
      return fail(
        'Ocean Auto Guard detected too many actions in a short time. This action was **blocked** and administrators have been notified.',
        true,
      );
    }

    const auditReason = clip(`${moderator.user.tag} (${moderator.id}): ${reasonText ?? 'No reason given'}`, 512);
    if (target && !target.user.bot) {
      await target
        .send(`You have been ${action === 'BAN' ? 'banned' : 'kicked'} from **${guild.name}**.\nReason: ${reasonText ?? 'Not specified'}`)
        .catch(() => undefined);
    }

    const deleteSeconds = action === 'BAN' ? (request.deleteMessageSeconds ?? 0) : 0;
    try {
      if (action === 'BAN') await guild.bans.create(targetId, { reason: auditReason, deleteMessageSeconds: deleteSeconds });
      else await target!.kick(auditReason);
    } catch (error) {
      return fail(`Action failed: ${describeError(error)}`);
    }

    const lines = [
      `**User:** ${userLabel(targetId, user?.tag)}`,
      `**Moderator:** ${userLabel(moderator.id, moderator.user.tag)}`,
      `**Reason:** ${reasonText ?? 'Not specified'}`,
    ];
    if (action === 'BAN' && !target) lines.push('**Note:** The user was not in the server and was banned by ID.');
    if (deleteSeconds > 0) lines.push(`**Deleted messages:** ${deletionWindow(deleteSeconds)}`);
    const caseLine = await this.recordCase({ guildId: guild.id, action, targetId, targetTag: user?.tag ?? null, moderatorId: moderator.id, reason: reasonText });
    if (caseLine) lines.push(caseLine.trim());
    this.log(
      guild.id,
      brandEmbed(action === 'BAN' ? COLORS.critical : COLORS.warning)
        .setTitle(action === 'BAN' ? 'Member Banned' : 'Member Kicked')
        .setDescription(lines.join('\n')),
      user,
      request.command,
    );
    return {
      ok: true,
      message: `${userMention(targetId)}${user ? ` \`${user.tag}\`` : ''} ${spec.past}.\n**Moderator:** ${userMention(moderator.id)}\n**Reason:** ${reasonText ?? 'Not specified'}${caseLine}`,
    };
  }

  private log(guildId: string, embed: EmbedBuilder, user: User | null, command: string | undefined, kind: ModerationLogKind = 'MEMBER'): void {
    const avatar = user?.displayAvatarURL?.();
    if (avatar) embed.setThumbnail(avatar);
    if (command) embed.setFooter({ text: `Ocean • Command: ${command}` });
    this.logSink?.(guildId, embed, kind);
  }

  /** Lifting a ban is not a destructive action, so it is logged but not counted by Guard. */
  private async unban(request: ModerationRequest): Promise<ModerationResult> {
    const { guild, moderator, targetId } = request;
    if (!moderator.permissions.has(PermissionFlagsBits.BanMembers)) return fail('You need the **Ban Members** permission to use this command.');
    if (!guild.members.me?.permissions.has(PermissionFlagsBits.BanMembers)) return fail(botPermissionHint('Ban Members'));

    // Looked up first so the log can name the user and show why they were banned.
    const ban = await guild.bans.fetch(targetId).catch((error: unknown) => (discordErrorCode(error) === RESTJSONErrorCodes.UnknownBan ? ('NOT_BANNED' as const) : null));
    if (ban === 'NOT_BANNED') return { ...fail(`${userMention(targetId)} (\`${targetId}\`) is not banned.`), notBanned: true };

    const reasonText = request.reason?.trim() || null;
    try {
      await guild.bans.remove(targetId, clip(`${moderator.user.tag} (${moderator.id}): ${reasonText ?? 'No reason given'}`, 512));
    } catch (error) {
      if (discordErrorCode(error) === RESTJSONErrorCodes.UnknownBan) return { ...fail(`${userMention(targetId)} (\`${targetId}\`) is not banned.`), notBanned: true };
      return fail(`Action failed: ${describeError(error)}`);
    }

    const lines = [
      `**User:** ${userLabel(targetId, ban?.user.tag)}`,
      `**Moderator:** ${userLabel(moderator.id, moderator.user.tag)}`,
      `**Reason:** ${reasonText ?? 'Not specified'}`,
    ];
    if (ban?.reason) lines.push(`**Original ban reason:** ${clip(ban.reason, 300)}`);
    const caseLine = await this.recordCase({ guildId: guild.id, action: 'UNBAN', targetId, targetTag: ban?.user.tag ?? null, moderatorId: moderator.id, reason: reasonText });
    if (caseLine) lines.push(caseLine.trim());
    this.log(guild.id, brandEmbed(COLORS.success).setTitle('Ban Lifted').setDescription(lines.join('\n')), ban?.user ?? null, request.command);
    return {
      ok: true,
      message: `The ban on ${userMention(targetId)}${ban ? ` \`${ban.user.tag}\`` : ''} was lifted.\n**Moderator:** ${userMention(moderator.id)}\n**Reason:** ${reasonText ?? 'Not specified'}${caseLine}`,
    };
  }

  /**
   * Wipes a text channel by cloning it (name, topic, permissions, slowmode,
   * category and position are kept) and deleting the original. Counted by
   * Guard as a channel deletion attributed to the moderator.
   */
  async nuke(request: NukeRequest): Promise<NukeResult> {
    const { guild, moderator, channel } = request;
    const me = guild.members.me;
    if (!channel.permissionsFor(moderator).has(PermissionFlagsBits.ManageChannels)) return fail('You need the **Manage Channels** permission in this channel.');
    if (!me || !channel.permissionsFor(me).has(PermissionFlagsBits.ManageChannels)) return fail(botPermissionHint('Manage Channels', true));

    const reasonText = request.reason?.trim() || null;
    const guard = await this.processor
      .processCommandAction(guild, {
        module: 'CHANNEL_DELETE',
        command: '/nuke',
        executorId: moderator.id,
        targetId: channel.id,
        targetType: 'CHANNEL',
        targetName: channel.name,
        reason: reasonText,
        dedupeId: `cmd:${request.invocationId}`,
      })
      .catch((error: unknown) => {
        this.logger.error({ err: error, guildId: guild.id }, 'Auto Guard could not evaluate the nuke action');
        return null;
      });
    const sanctioned = guard?.outcome && !guard.outcome.duplicate && ENFORCED.has(guard.outcome.action);
    if (sanctioned || !channel.permissionsFor(moderator).has(PermissionFlagsBits.ManageChannels)) {
      return fail('Ocean Auto Guard detected too many channel deletions in a short time. This action was **blocked** and administrators have been notified.', true);
    }

    const auditReason = clip(`Nuke — ${moderator.user.tag} (${moderator.id}): ${reasonText ?? 'No reason given'}`, 512);
    const position = channel.rawPosition;
    let fresh: NukeableChannel;
    try {
      fresh = await channel.clone({ reason: auditReason });
    } catch (error) {
      return fail(`The channel could not be cloned: ${describeError(error)}`);
    }
    this.selfActions?.register(guild.id, 'CHANNEL_DELETE', channel.id);
    try {
      await channel.delete(auditReason);
    } catch (error) {
      this.selfActions?.unregister(guild.id, 'CHANNEL_DELETE', channel.id);
      await fresh.delete('Nuke failed, clone removed').catch(() => undefined);
      return fail(`The channel could not be deleted: ${describeError(error)}`);
    }
    if (fresh.rawPosition !== position) await fresh.setPosition(position, { reason: auditReason }).catch(() => undefined);

    await fresh
      .send({
        embeds: [
          brandEmbed(COLORS.critical)
            .setTitle('Channel Reset')
            .setDescription(`This channel was reset by ${userMention(moderator.id)}.${reasonText ? `\n**Reason:** ${reasonText}` : ''}`),
        ],
        allowedMentions: { parse: [] },
      })
      .catch(() => undefined);

    const caseLine = await this.recordCase({ guildId: guild.id, action: 'NUKE', targetId: fresh.id, targetTag: `#${channel.name}`, moderatorId: moderator.id, reason: reasonText });
    const text = `**#${channel.name}** was reset → ${fresh.toString()}\n**Moderator:** ${userMention(moderator.id)}\n**Reason:** ${reasonText ?? 'Not specified'}${caseLine}`;
    this.log(
      guild.id,
      brandEmbed(COLORS.critical)
        .setTitle('Channel Reset (Nuke)')
        .setDescription(
          `**Channel:** ${fresh.toString()} \`#${channel.name}\`\n**Moderator:** ${userLabel(moderator.id, moderator.user.tag)}\n**Reason:** ${reasonText ?? 'Not specified'}\n` +
            `**Old channel ID:** \`${channel.id}\`\n**New channel ID:** \`${fresh.id}\``,
        ),
      null,
      '/nuke',
      'CHANNEL',
    );
    return { ok: true, message: text, channel: fresh };
  }
}
