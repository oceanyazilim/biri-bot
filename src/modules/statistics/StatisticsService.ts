import type { Guild } from 'discord.js';
import type { SelfActionRegistry } from '../../services/SelfActionRegistry';
import type { Logger } from '../../utils/logger';
import { TimerRegistry } from '../../utils/timers';
import type { ResourceService, SettingsService } from '../settings/SettingsService';
import { statisticsName } from '../setup/layout';

export interface MemberCounts {
  all: number;
  members: number;
  bots: number;
}

/** Discord allows two renames per channel per ten minutes; Ocean stays well below that. */
export const MIN_RENAME_INTERVAL_MS = 6 * 60 * 1000;
export const UPDATE_DEBOUNCE_MS = 15_000;

const STAT_KEYS = [
  { key: 'stat:all', field: 'allMembersName', count: (c: MemberCounts) => c.all },
  { key: 'stat:members', field: 'membersName', count: (c: MemberCounts) => c.members },
  { key: 'stat:bots', field: 'botsName', count: (c: MemberCounts) => c.bots },
] as const;

/**
 * Live member statistics in channel names. Join/leave events only mark a guild
 * dirty; a debounced, rate-limit-aware queue renames a channel at most once per
 * MIN_RENAME_INTERVAL_MS and only when its name actually changes.
 */
export class StatisticsService {
  private readonly timers: TimerRegistry;
  private readonly lastRename = new Map<string, number>();
  private readonly fetched = new Set<string>();

  constructor(
    private readonly settings: SettingsService,
    private readonly resources: ResourceService,
    private readonly selfActions: SelfActionRegistry,
    private readonly logger: Logger,
    private readonly membersIntent: boolean,
    private readonly now: () => number = Date.now,
  ) {
    this.timers = new TimerRegistry((key, error) => this.logger.warn({ err: error, key }, 'Statistics update failed'));
  }

  /**
   * Total from the gateway (always accurate); bots from the member cache, which
   * is filled once per guild when the Server Members intent is available.
   */
  async counts(guild: Guild): Promise<MemberCounts> {
    if (this.membersIntent && !this.fetched.has(guild.id) && guild.memberCount <= 25_000) {
      await guild.members.fetch().catch((error: unknown) => this.logger.debug({ err: error }, 'Member list fetch failed'));
      this.fetched.add(guild.id);
    }
    const all = guild.memberCount;
    const bots = guild.members.cache.filter((member) => member.user.bot).size;
    return { all, bots, members: Math.max(0, all - bots) };
  }

  /** Called from member join/leave events. */
  schedule(guild: Guild, delayMs = UPDATE_DEBOUNCE_MS): void {
    this.timers.schedule(`update:${guild.id}`, delayMs, () => this.update(guild));
  }

  async update(guild: Guild): Promise<void> {
    const settings = await this.settings.get(guild.id);
    if (!settings.modules.statistics) return;
    const counts = await this.counts(guild);
    let retryIn = 0;
    for (const stat of STAT_KEYS) {
      const id = await this.resources.id(guild.id, stat.key);
      const channel = id ? guild.channels.cache.get(id) : undefined;
      if (!channel || !('setName' in channel)) continue;
      const name = statisticsName(settings.statistics[stat.field], stat.count(counts));
      if (channel.name === name) continue;
      const wait = (this.lastRename.get(channel.id) ?? 0) + MIN_RENAME_INTERVAL_MS - this.now();
      if (wait > 0) {
        retryIn = Math.max(retryIn, wait);
        continue;
      }
      this.lastRename.set(channel.id, this.now());
      this.selfActions.register(guild.id, 'CHANNEL_UPDATE', channel.id);
      await channel.setName(name, 'Ocean: server statistics').catch((error: unknown) => this.logger.debug({ err: error, channelId: channel.id }, 'Statistics rename failed'));
    }
    // Some channels were rate limited: try again once their window has passed.
    if (retryIn > 0) this.schedule(guild, retryIn + 1_000);
  }

  forget(guildId: string): void {
    this.timers.cancel(`update:${guildId}`);
    this.fetched.delete(guildId);
  }

  shutdown(): void {
    this.timers.cancelAll();
  }
}
