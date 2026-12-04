import { ChannelType, PermissionFlagsBits, type Guild, type GuildTextBasedChannel, type Message } from 'discord.js';
import type { Logger } from '../../utils/logger';
import { TimerRegistry } from '../../utils/timers';

export interface MediaCleanupOptions {
  /** Channels to clean. Empty = text channels whose name contains "general" or "chat". */
  channelIds: string[];
  delayMs: number;
  /** Only suspects' media is removed; everyone else may post freely. */
  isSuspect: (guildId: string, userId: string) => Promise<boolean>;
}

const LINK_PATTERN = /\bhttps?:\/\/\S+|\bdiscord(?:\.gg|(?:app)?\.com\/invite)\/\S+/i;
/** Name fragments (lower-cased, letters and digits only) that mark a chat channel when no ids are configured. */
const CHAT_CHANNEL_KEYWORDS = ['general', 'chat'];
/** Discord only bulk-deletes messages younger than 14 days. */
const BULK_DELETE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000 - 60_000;

export function normalizeChannelName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

/** Images, GIFs, videos, any file, and links (including GIF links from the picker). */
export function isMediaMessage(message: Pick<Message, 'content' | 'attachments' | 'embeds'>): boolean {
  if (message.attachments.size > 0) return true;
  if (message.embeds.some((embed) => embed.image || embed.video)) return true;
  return LINK_PATTERN.test(message.content);
}

/**
 * Removes images, GIFs and links posted by users on the suspect list from the
 * chat channel a fixed time after they were posted. Everyone else's media stays. Pending deletions live in memory; after a restart `sweepGuild`
 * catches up on messages that were posted before the bot went down.
 */
export class MediaCleanupService {
  private readonly timers: TimerRegistry;

  constructor(
    private readonly options: MediaCleanupOptions,
    private readonly logger: Logger,
  ) {
    this.timers = new TimerRegistry((key, error) => this.logger.warn({ err: error, key }, 'Media cleanup timer failed'));
  }

  isCleanedChannel(channel: { id: string; name?: string; parentId?: string | null; type?: ChannelType }): boolean {
    if (this.options.channelIds.length > 0) return this.options.channelIds.includes(channel.id);
    // Default selection is limited to text channels (not voice channel chats or threads).
    if (channel.type !== undefined && channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildAnnouncement) return false;
    if (typeof channel.name !== 'string') return false;
    const normalized = normalizeChannelName(channel.name);
    return CHAT_CHANNEL_KEYWORDS.some((keyword) => normalized.includes(keyword));
  }

  async handleMessage(message: Message<true>): Promise<void> {
    if (message.author.id === message.client.user.id) return;
    if (!this.isCleanedChannel(message.channel) || !isMediaMessage(message)) return;
    if (!(await this.options.isSuspect(message.guildId, message.author.id))) return;
    const age = Date.now() - message.createdTimestamp;
    this.schedule(message, this.options.delayMs - age);
  }

  private schedule(message: Message<true>, delayMs: number): void {
    this.timers.schedule(`media:${message.id}`, delayMs, async () => {
      if (message.pinned) return;
      await message.delete().catch((error: unknown) => this.logger.debug({ err: error, messageId: message.id }, 'Could not delete media message'));
    });
  }

  /** Startup catch-up: deletes suspects' overdue media among the latest 100 messages and schedules the rest. */
  async sweepGuild(guild: Guild): Promise<void> {
    const me = guild.members.me;
    for (const channel of guild.channels.cache.values()) {
      if (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildAnnouncement) continue;
      if (!this.isCleanedChannel(channel)) continue;
      if (!me || !channel.permissionsFor(me)?.has(PermissionFlagsBits.ManageMessages | PermissionFlagsBits.ReadMessageHistory)) {
        this.logger.warn({ guildId: guild.id, channelId: channel.id }, 'Chat media cleanup is missing Manage Messages / Read Message History');
        continue;
      }
      await this.sweepChannel(channel).catch((error: unknown) => this.logger.warn({ err: error, channelId: channel.id }, 'Could not sweep chat channel'));
    }
  }

  private async sweepChannel(channel: GuildTextBasedChannel): Promise<void> {
    const messages = await channel.messages.fetch({ limit: 100 });
    const now = Date.now();
    const overdue: Message<true>[] = [];
    for (const message of messages.values()) {
      if (message.author.id === channel.client.user.id || message.pinned || !isMediaMessage(message)) continue;
      if (!(await this.options.isSuspect(channel.guildId, message.author.id))) continue;
      const age = now - message.createdTimestamp;
      if (age >= this.options.delayMs) overdue.push(message);
      else this.schedule(message, this.options.delayMs - age);
    }
    const bulk = overdue.filter((m) => now - m.createdTimestamp < BULK_DELETE_MAX_AGE_MS);
    if (bulk.length > 1 && 'bulkDelete' in channel) await channel.bulkDelete(bulk, true);
    else for (const message of bulk) await message.delete().catch(() => undefined);
    for (const message of overdue.filter((m) => now - m.createdTimestamp >= BULK_DELETE_MAX_AGE_MS)) await message.delete().catch(() => undefined);
  }

  get pending(): number {
    return this.timers.size;
  }

  shutdown(): void {
    this.timers.cancelAll();
  }
}
