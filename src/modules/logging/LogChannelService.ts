import {
  ChannelType,
  OverwriteType,
  PermissionFlagsBits,
  type CategoryChannel,
  type Guild,
  type GuildBasedChannel,
  type OverwriteResolvable,
  type TextChannel,
} from 'discord.js';
import {
  COLORS,
  LEGACY_LOG_CATEGORY_NAMES,
  LEGACY_LOG_CHANNEL_NAMES,
  LOG_CATEGORY_NAME,
  LOG_CHANNEL_NAMES,
  LOG_CHANNEL_TOPICS,
  LOG_RECOVERY_MAX,
  LOG_RECOVERY_WINDOW_MS,
  type LogChannelKind,
  type LogStructureKind,
} from '../../config/constants';
import type { GuardRepository, LogChannelConfig, LogChannelRepository } from '../../database/repositories/types';
import type { SelfActionRegistry } from '../../services/SelfActionRegistry';
import { KeyedMutex } from '../../utils/async';
import { describeError } from '../../utils/discordErrors';
import { channelMention, formatDateTime } from '../../utils/format';
import type { Logger } from '../../utils/logger';
import { TimerRegistry } from '../../utils/timers';
import { brandEmbed } from './embeds';
import type { ChannelResolver, LogDispatcher } from './LogDispatcher';

export interface EnsureResult {
  created: LogStructureKind[];
  reused: LogStructureKind[];
  failed: Array<{ kind: LogStructureKind; reason: string }>;
  /** Channels from the previous Biri version that are no longer used (never deleted automatically). */
  legacy?: string[];
}

/** Extra role overwrites (staff roles) applied to log channels Ocean creates itself. */
export type StaffOverwriteProvider = (guild: Guild, channelName: string) => Promise<OverwriteResolvable[]>;

const RECOVERY_DELAY_MS = 3_000;

/**
 * Creates, reuses and recovers Ocean's log channels inside the staff category.
 * Several log kinds share one channel (server-logs, moderation-logs, bot-logs,
 * ticket-logs). Channel IDs are persisted so restarts never create duplicates.
 */
export class LogChannelService implements ChannelResolver {
  private readonly cache = new Map<string, Map<LogStructureKind, LogChannelConfig>>();
  private readonly mutex = new KeyedMutex();
  private readonly recoveryTimers: TimerRegistry;
  private dispatcher: LogDispatcher | null = null;
  private staffOverwrites: StaffOverwriteProvider | null = null;

  constructor(
    private readonly repo: LogChannelRepository,
    private readonly guardRepo: GuardRepository,
    private readonly selfActions: SelfActionRegistry,
    private readonly logger: Logger,
  ) {
    this.recoveryTimers = new TimerRegistry((key, error) => this.logger.error({ err: error, key }, 'Log channel recovery failed'));
  }

  attachDispatcher(dispatcher: LogDispatcher): void {
    this.dispatcher = dispatcher;
  }

  setStaffOverwriteProvider(provider: StaffOverwriteProvider): void {
    this.staffOverwrites = provider;
  }

  private async load(guildId: string): Promise<Map<LogStructureKind, LogChannelConfig>> {
    const cached = this.cache.get(guildId);
    if (cached) return cached;
    const rows = await this.repo.list(guildId);
    const map = new Map<LogStructureKind, LogChannelConfig>();
    for (const row of rows) map.set(row.kind as LogStructureKind, row);
    this.cache.set(guildId, map);
    return map;
  }

  async getChannelId(guildId: string, kind: LogChannelKind): Promise<string | null> {
    try {
      return (await this.load(guildId)).get(kind)?.channelId ?? null;
    } catch (error) {
      this.logger.warn({ err: error, guildId }, 'Log channel configuration could not be read');
      return null;
    }
  }

  /** Returns the log structure kind for a channel id, or null when it is not an Ocean log channel. */
  async kindOf(guildId: string, channelId: string): Promise<LogStructureKind | null> {
    const map = await this.load(guildId);
    for (const [kind, row] of map) if (row.channelId === channelId) return kind;
    return null;
  }

  async isConfigured(guildId: string): Promise<boolean> {
    return (await this.load(guildId)).size > 0;
  }

  /** Points log kinds at channels created by the server setup (no Discord calls). */
  async adopt(guildId: string, mapping: Partial<Record<LogStructureKind, string>>): Promise<void> {
    await this.mutex.run(`ensure:${guildId}`, async () => {
      const map = await this.load(guildId);
      for (const [kind, channelId] of Object.entries(mapping) as Array<[LogStructureKind, string | undefined]>) {
        if (!channelId || map.get(kind)?.channelId === channelId) continue;
        map.set(kind, await this.repo.upsert(guildId, kind, channelId));
      }
    });
  }

  missingPermissions(guild: Guild): string[] {
    const me = guild.members.me;
    if (!me) return ['Ocean member not found'];
    const missing: string[] = [];
    if (!me.permissions.has(PermissionFlagsBits.ManageChannels)) missing.push('Manage Channels');
    if (!me.permissions.has(PermissionFlagsBits.ManageRoles)) missing.push('Manage Roles');
    if (!me.permissions.has(PermissionFlagsBits.ViewChannel)) missing.push('View Channels');
    if (!me.permissions.has(PermissionFlagsBits.SendMessages)) missing.push('Send Messages');
    if (!me.permissions.has(PermissionFlagsBits.EmbedLinks)) missing.push('Embed Links');
    return missing;
  }

  private async overwrites(guild: Guild, channelName: string): Promise<OverwriteResolvable[]> {
    const botId = guild.members.me?.id ?? guild.client.user.id;
    const staff = this.staffOverwrites ? await this.staffOverwrites(guild, channelName).catch(() => []) : [];
    return [
      { id: guild.roles.everyone.id, type: OverwriteType.Role, deny: [PermissionFlagsBits.ViewChannel] },
      {
        id: botId,
        type: OverwriteType.Member,
        allow: [
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.EmbedLinks,
          PermissionFlagsBits.AttachFiles,
          PermissionFlagsBits.ReadMessageHistory,
        ],
      },
      ...staff,
    ];
  }

  /**
   * Ensures the staff category and requested log channels exist. Existing
   * channels (by stored id, then by name inside the category) are reused.
   * Channels left over from the previous Biri version are re-pointed to the new
   * shared channels and reported, never deleted.
   */
  ensureStructure(guild: Guild, kinds: readonly LogChannelKind[]): Promise<EnsureResult> {
    return this.mutex.run(`ensure:${guild.id}`, () => this.ensureStructureLocked(guild, kinds));
  }

  private async ensureStructureLocked(guild: Guild, kinds: readonly LogChannelKind[]): Promise<EnsureResult> {
    const result: EnsureResult = { created: [], reused: [], failed: [], legacy: [] };
    const map = await this.load(guild.id);

    const category = await this.ensureCategory(guild, map, result);
    if (!category) return result;

    for (const kind of kinds) {
      const name = LOG_CHANNEL_NAMES[kind];
      try {
        const existing = await this.existingChannel(guild, map.get(kind)?.channelId);
        if (existing && existing.type === ChannelType.GuildText && !LEGACY_LOG_CHANNEL_NAMES.includes(existing.name)) {
          result.reused.push(kind);
          continue;
        }
        if (existing && LEGACY_LOG_CHANNEL_NAMES.includes(existing.name)) result.legacy?.push(existing.id);

        const byName =
          category.children.cache.find((child): child is TextChannel => child.type === ChannelType.GuildText && child.name === name) ??
          this.sharedChannel(guild, map, name);
        if (byName) {
          map.set(kind, await this.repo.upsert(guild.id, kind, byName.id));
          result.reused.push(kind);
          continue;
        }
        const channel = await guild.channels.create({
          name,
          type: ChannelType.GuildText,
          parent: category.id,
          topic: LOG_CHANNEL_TOPICS[name],
          permissionOverwrites: await this.overwrites(guild, name),
          reason: 'Ocean log channel setup',
        });
        this.selfActions.register(guild.id, 'CHANNEL_CREATE', channel.id);
        map.set(kind, await this.repo.upsert(guild.id, kind, channel.id));
        result.created.push(kind);
      } catch (error) {
        this.logger.warn({ err: error, guildId: guild.id, kind }, 'Log channel could not be created');
        result.failed.push({ kind, reason: describeError(error) });
      }
    }
    result.legacy = [...new Set(result.legacy)];
    return result;
  }

  /** Another kind may already point at a channel with the same shared name (e.g. one adopted from setup). */
  private sharedChannel(guild: Guild, map: Map<LogStructureKind, LogChannelConfig>, name: string): TextChannel | null {
    for (const [kind, row] of map) {
      if (kind === 'CATEGORY') continue;
      const channel = guild.channels.cache.get(row.channelId);
      if (channel?.type === ChannelType.GuildText && LOG_CHANNEL_NAMES[kind as LogChannelKind] === name && !LEGACY_LOG_CHANNEL_NAMES.includes(channel.name)) {
        return channel;
      }
    }
    return null;
  }

  private async ensureCategory(
    guild: Guild,
    map: Map<LogStructureKind, LogChannelConfig>,
    result: EnsureResult,
  ): Promise<CategoryChannel | null> {
    try {
      const stored = await this.existingChannel(guild, map.get('CATEGORY')?.channelId);
      if (stored && stored.type === ChannelType.GuildCategory && !LEGACY_LOG_CATEGORY_NAMES.includes(stored.name)) {
        result.reused.push('CATEGORY');
        return stored;
      }
      if (stored && LEGACY_LOG_CATEGORY_NAMES.includes(stored.name)) result.legacy?.push(stored.id);
      const byName = guild.channels.cache.find(
        (channel): channel is CategoryChannel => channel.type === ChannelType.GuildCategory && channel.name === LOG_CATEGORY_NAME,
      );
      if (byName) {
        map.set('CATEGORY', await this.repo.upsert(guild.id, 'CATEGORY', byName.id));
        result.reused.push('CATEGORY');
        return byName;
      }
      const category = await guild.channels.create({
        name: LOG_CATEGORY_NAME,
        type: ChannelType.GuildCategory,
        permissionOverwrites: await this.overwrites(guild, LOG_CATEGORY_NAME),
        reason: 'Ocean staff category',
      });
      this.selfActions.register(guild.id, 'CHANNEL_CREATE', category.id);
      map.set('CATEGORY', await this.repo.upsert(guild.id, 'CATEGORY', category.id));
      result.created.push('CATEGORY');
      return category;
    } catch (error) {
      this.logger.warn({ err: error, guildId: guild.id }, 'Staff category could not be created');
      result.failed.push({ kind: 'CATEGORY', reason: describeError(error) });
      return null;
    }
  }

  private async existingChannel(guild: Guild, channelId: string | undefined): Promise<GuildBasedChannel | null> {
    if (!channelId) return null;
    return guild.channels.cache.get(channelId) ?? (await guild.channels.fetch(channelId).catch(() => null));
  }

  /**
   * Called for every deleted channel. When it is one of Ocean's log channels the
   * deletion is recorded and a rate-limited recovery is scheduled.
   */
  async handleChannelDeleted(guild: Guild, channelId: string, channelName: string): Promise<void> {
    if (this.selfActions.isSelfAction(guild.id, 'CHANNEL_DELETE', channelId)) return;
    const kind = await this.kindOf(guild.id, channelId);
    if (!kind) return;

    await this.guardRepo
      .recordEvent({
        guildId: guild.id,
        module: 'SYSTEM',
        eventType: 'LOG_CHANNEL_DELETED',
        auditEntryId: null,
        executorId: null,
        executorVerified: false,
        targetId: channelId,
        targetType: 'CHANNEL',
        targetName: channelName,
        details: JSON.stringify({ kind }),
        severity: 'HIGH',
        actionTaken: 'LOGGED',
        actionSucceeded: null,
        occurredAt: new Date(),
      })
      .catch((error: unknown) => this.logger.error({ err: error, guildId: guild.id }, 'Log channel deletion could not be recorded'));

    const row = (await this.load(guild.id)).get(kind);
    if (!row) return;
    const now = Date.now();
    const windowStart = row.recoveryWindowStart?.getTime() ?? 0;
    const inWindow = now - windowStart < LOG_RECOVERY_WINDOW_MS;
    const count = inWindow ? row.recoveryCount : 0;
    if (count >= LOG_RECOVERY_MAX) {
      this.logger.warn({ guildId: guild.id, kind }, 'Log channel recovery limit reached; not recreating');
      this.dispatcher?.enqueue(
        guild.id,
        'SYSTEM',
        brandEmbed(COLORS.critical)
          .setTitle('Log Channel Recovery Stopped')
          .setDescription(
            `\`${channelName}\` was deleted repeatedly in a short time. Automatic recovery has been stopped to prevent a loop.\n` +
              'Run `/setup repair` to recreate the channels.',
          ),
      );
      return;
    }
    const nextWindowStart = inWindow && row.recoveryWindowStart ? row.recoveryWindowStart : new Date(now);
    row.recoveryCount = count + 1;
    row.recoveryWindowStart = nextWindowStart;
    await this.repo.updateRecovery(row.id, row.recoveryCount, nextWindowStart).catch(() => undefined);

    // Wait briefly so the recovery does not race an ongoing mass deletion, then rebuild.
    this.recoveryTimers.schedule(`recover:${guild.id}`, RECOVERY_DELAY_MS, async () => {
      const kinds = [...(await this.load(guild.id)).keys()].filter((k): k is LogChannelKind => k !== 'CATEGORY');
      const ensured = await this.ensureStructure(guild, kinds);
      if (ensured.created.length === 0) return;
      const target = await this.getChannelId(guild.id, 'SYSTEM');
      this.dispatcher?.enqueue(
        guild.id,
        'SYSTEM',
        brandEmbed(COLORS.warning)
          .setTitle('Log Channel Recovered')
          .setDescription(
            `The deleted log structure was recreated: **${[...new Set(ensured.created.map((k) => (k === 'CATEGORY' ? LOG_CATEGORY_NAME : LOG_CHANNEL_NAMES[k])))].join(', ')}**\n` +
              `Time: ${formatDateTime(new Date())}${target ? `\nBot logs: ${channelMention(target)}` : ''}`,
          ),
      );
    });
  }

  invalidate(guildId: string): void {
    this.cache.delete(guildId);
  }

  shutdown(): void {
    this.recoveryTimers.cancelAll();
  }
}
