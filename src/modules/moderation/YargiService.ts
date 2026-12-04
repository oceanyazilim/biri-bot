import { AuditLogEvent, PermissionFlagsBits, type EmbedBuilder, type Guild } from 'discord.js';
import { isBotOwner } from '../../config/owners';
import { COLORS } from '../../config/constants';
import type { YargiRecord, YargiRepository } from '../../database/repositories/types';
import { describeError } from '../../utils/discordErrors';
import { clip, discordTimestamp, userLabel } from '../../utils/format';
import type { Logger } from '../../utils/logger';
import { brandEmbed } from '../logging/embeds';

export type YargiTrigger = 'UNBAN' | 'JOIN';

/** How long after a ban removal its audit entry is still attributed to it. */
const UNBAN_AUDIT_WINDOW_MS = 30_000;

/**
 * Permanent bans issued with `.permaban`. A permabanned user stays banned until
 * `.unpermaban`: when anyone lifts the ban another way (Discord menu, `/unban`,
 * another bot) or the user gets back in, Ocean bans them again.
 */
export class YargiService {
  private logSink: ((guildId: string, embed: EmbedBuilder) => void) | null = null;
  /** Users currently being re-banned, so overlapping events act once. */
  private readonly inFlight = new Set<string>();

  constructor(
    private readonly repo: YargiRepository,
    private readonly logger: Logger,
  ) {}

  setLogSink(sink: (guildId: string, embed: EmbedBuilder) => void): void {
    this.logSink = sink;
  }

  record(entry: { guildId: string; userId: string; userTag: string | null; moderatorId: string; reason: string | null }): Promise<void> {
    return this.repo.upsert(entry);
  }

  find(guildId: string, userId: string): Promise<YargiRecord | null> {
    return this.repo.find(guildId, userId);
  }

  list(guildId: string): Promise<YargiRecord[]> {
    return this.repo.list(guildId);
  }

  /** Removes the user from the list and returns the record that was removed. */
  async release(guildId: string, userId: string): Promise<YargiRecord | null> {
    const record = await this.repo.find(guildId, userId);
    if (record) await this.repo.remove(guildId, userId);
    return record;
  }

  /** Puts a removed record back, e.g. when lifting the ban failed afterwards. */
  restore(record: YargiRecord): Promise<void> {
    return this.repo.upsert(record);
  }

  /** Bans a permabanned user again. Returns whether a ban was issued. Never throws. */
  async enforce(guild: Guild, userId: string, trigger: YargiTrigger, userTag: string | null = null): Promise<boolean> {
    // Ocean never bans its owner, not even when an old record lists them.
    if (isBotOwner(userId)) return false;
    const key = `${guild.id}:${userId}`;
    if (this.inFlight.has(key)) return false;
    this.inFlight.add(key);
    try {
      const record = await this.repo.find(guild.id, userId);
      if (!record) return false;
      const tag = userTag ?? record.userTag;
      // Read before banning: the ban removal entry is what tells us who lifted it.
      const liftedBy = trigger === 'UNBAN' ? await this.unbanExecutor(guild, userId) : null;

      if (!guild.members.me?.permissions.has(PermissionFlagsBits.BanMembers)) {
        this.report(guild, record, tag, trigger, liftedBy, "Could not re-ban: Ocean is missing the **Ban Members** permission.");
        return false;
      }
      try {
        await guild.bans.create(userId, {
          reason: clip(`Permaban — original decision by ${record.moderatorId}: ${record.reason ?? 'No reason given'}. Lift with .unpermaban`, 512),
        });
      } catch (error) {
        this.logger.warn({ err: error, guildId: guild.id, userId }, 'Could not re-ban permabanned user');
        this.report(guild, record, tag, trigger, liftedBy, `Could not re-ban: ${describeError(error)}`);
        return false;
      }
      await this.repo.incrementReban(guild.id, userId).catch(() => undefined);
      this.report(guild, { ...record, rebanCount: record.rebanCount + 1 }, tag, trigger, liftedBy, null);
      return true;
    } catch (error) {
      this.logger.error({ err: error, guildId: guild.id, userId }, 'Permaban check failed');
      return false;
    } finally {
      this.inFlight.delete(key);
    }
  }

  private async unbanExecutor(guild: Guild, userId: string): Promise<string | null> {
    if (!guild.members.me?.permissions.has(PermissionFlagsBits.ViewAuditLog)) return null;
    try {
      const logs = await guild.fetchAuditLogs({ type: AuditLogEvent.MemberBanRemove, limit: 5 });
      const entry = [...logs.entries.values()].find(
        (e) => e.targetId === userId && Date.now() - e.createdTimestamp < UNBAN_AUDIT_WINDOW_MS,
      );
      return entry?.executorId ?? null;
    } catch {
      return null;
    }
  }

  private report(guild: Guild, record: YargiRecord, tag: string | null, trigger: YargiTrigger, liftedBy: string | null, failure: string | null): void {
    const lines = [
      `**User:** ${userLabel(record.userId, tag)}`,
      trigger === 'UNBAN'
        ? `**Event:** Ban lifted${liftedBy ? ` — lifted by: ${userLabel(liftedBy)}` : ''}`
        : '**Event:** Rejoined the server',
      `**Original decision:** ${userLabel(record.moderatorId)} • ${discordTimestamp(record.createdAt, 'f')}`,
      `**Reason:** ${record.reason ?? 'Not specified'}`,
    ];
    if (!failure) lines.push(`**Re-bans:** ${record.rebanCount}`);
    else lines.push(`**Failed:** ${failure}`);
    lines.push('', 'Only authorized operators can lift a permaban with `.unpermaban`.');
    this.logSink?.(
      guild.id,
      brandEmbed(failure ? COLORS.warning : COLORS.critical)
        .setTitle(failure ? 'Permabanned User Could Not Be Banned' : 'Permabanned User Banned Again')
        .setDescription(lines.join('\n')),
    );
  }
}
