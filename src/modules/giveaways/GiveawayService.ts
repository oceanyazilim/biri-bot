import { randomInt } from 'node:crypto';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, type Client, type GuildMember, type TextChannel } from 'discord.js';
import { COLORS } from '../../config/constants';
import type { Giveaway, GiveawayRepository } from '../../database/repositories/oceanTypes';
import { customId } from '../../types/command';
import { clip, discordTimestamp, splitCsv, userMention } from '../../utils/format';
import type { Logger } from '../../utils/logger';
import { TimerRegistry } from '../../utils/timers';
import { brandEmbed } from '../logging/embeds';

/** setTimeout cannot exceed ~24.8 days; longer giveaways are re-armed. */
const MAX_TIMER_MS = 24 * 24 * 60 * 60 * 1000;
export const MAX_GIVEAWAY_DURATION_SEC = 60 * 24 * 60 * 60;
const COUNT_REFRESH_MS = 10_000;

export interface GiveawayResult {
  ok: boolean;
  message: string;
}

/** Unbiased random selection of up to `count` distinct entrants. */
export function pickWinners(entrants: readonly string[], count: number, random: (max: number) => number = (max) => randomInt(max)): string[] {
  const pool = [...new Set(entrants)];
  const winners: string[] = [];
  while (winners.length < count && pool.length > 0) {
    const index = random(pool.length);
    winners.push(...pool.splice(index, 1));
  }
  return winners;
}

/**
 * Free-entry community giveaways. Entries are stored in the database and end
 * timers are restored on startup, so giveaways survive restarts. No payments,
 * wagering or paid participation exist anywhere in this module.
 */
export class GiveawayService {
  private readonly timers: TimerRegistry;
  private client: Client | null = null;

  constructor(
    private readonly repo: GiveawayRepository,
    private readonly logger: Logger,
  ) {
    this.timers = new TimerRegistry((key, error) => this.logger.warn({ err: error, key }, 'Giveaway timer failed'));
  }

  attach(client: Client): void {
    this.client = client;
  }

  buildMessage(giveaway: Giveaway, entries: number) {
    const ended = giveaway.status !== 'ACTIVE';
    const winners = splitCsv(giveaway.winnerIds);
    const roles = splitCsv(giveaway.eligibleRoleIds);
    const embed = brandEmbed(COLORS.primary, 'Giveaways')
      .setTitle(giveaway.title)
      .setDescription(clip(giveaway.prize, 2000))
      .addFields(
        { name: ended ? 'Ended' : 'Ends', value: discordTimestamp(ended ? (giveaway.endedAt ?? giveaway.endsAt) : giveaway.endsAt, 'R'), inline: true },
        { name: 'Winners', value: String(giveaway.winnerCount), inline: true },
        { name: 'Entries', value: String(entries), inline: true },
        { name: 'Hosted by', value: userMention(giveaway.hostId), inline: true },
      );
    if (roles.length > 0) embed.addFields({ name: 'Eligible roles', value: roles.map((id) => `<@&${id}>`).join(', '), inline: true });
    if (giveaway.status === 'ENDED') embed.addFields({ name: 'Result', value: winners.length > 0 ? winners.map(userMention).join(', ') : 'No valid entries' });
    if (giveaway.status === 'CANCELLED') embed.addFields({ name: 'Status', value: 'Cancelled' });
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(customId('giveaway', 'enter', giveaway.id)).setLabel('Enter').setStyle(ButtonStyle.Primary).setDisabled(ended),
      new ButtonBuilder().setCustomId(customId('giveaway', 'leave', giveaway.id)).setLabel('Leave').setStyle(ButtonStyle.Secondary).setDisabled(ended),
    );
    return { embeds: [embed], components: [row], allowedMentions: { parse: [] as [] } };
  }

  async create(
    host: GuildMember,
    channel: TextChannel,
    input: { title: string; prize: string; winnerCount: number; durationSec: number; eligibleRoleIds: string[] },
  ): Promise<Giveaway> {
    const giveaway = await this.repo.create({
      guildId: host.guild.id,
      channelId: channel.id,
      title: clip(input.title, 256),
      prize: clip(input.prize, 2000),
      winnerCount: input.winnerCount,
      endsAt: new Date(Date.now() + input.durationSec * 1000),
      eligibleRoleIds: input.eligibleRoleIds,
      hostId: host.id,
    });
    const message = await channel.send(this.buildMessage(giveaway, 0));
    await this.repo.setMessage(giveaway.id, message.id);
    this.schedule(giveaway);
    return { ...giveaway, messageId: message.id };
  }

  schedule(giveaway: Giveaway): void {
    const delay = giveaway.endsAt.getTime() - Date.now();
    if (delay > MAX_TIMER_MS) {
      this.timers.schedule(`end:${giveaway.id}`, MAX_TIMER_MS, () => this.schedule(giveaway));
      return;
    }
    this.timers.schedule(`end:${giveaway.id}`, Math.max(0, delay), async () => {
      await this.end(giveaway.id, null);
    });
  }

  /** Restores timers for every active giveaway; overdue ones end immediately. */
  async restore(): Promise<number> {
    const active = await this.repo.listActive();
    for (const giveaway of active) this.schedule(giveaway);
    return active.length;
  }

  async enter(member: GuildMember, id: string): Promise<GiveawayResult> {
    const giveaway = await this.repo.get(id);
    if (!giveaway || giveaway.guildId !== member.guild.id) return { ok: false, message: 'This giveaway no longer exists.' };
    if (giveaway.status !== 'ACTIVE' || giveaway.endsAt.getTime() <= Date.now()) return { ok: false, message: 'This giveaway has ended.' };
    if (member.user.bot) return { ok: false, message: 'Bots cannot enter giveaways.' };
    const roles = splitCsv(giveaway.eligibleRoleIds);
    if (roles.length > 0 && !roles.some((roleId) => member.roles.cache.has(roleId))) {
      return { ok: false, message: `This giveaway is open to ${roles.map((r) => `<@&${r}>`).join(', ')} only.` };
    }
    if (!(await this.repo.addEntry(id, member.id))) return { ok: false, message: 'You have already entered this giveaway.' };
    this.refreshSoon(giveaway);
    return { ok: true, message: 'You have entered the giveaway. Good luck!' };
  }

  async leave(member: GuildMember, id: string): Promise<GiveawayResult> {
    const giveaway = await this.repo.get(id);
    if (!giveaway || giveaway.status !== 'ACTIVE') return { ok: false, message: 'This giveaway has ended.' };
    if (!(await this.repo.removeEntry(id, member.id))) return { ok: false, message: 'You have not entered this giveaway.' };
    this.refreshSoon(giveaway);
    return { ok: true, message: 'You have left the giveaway.' };
  }

  /** Entry counts are refreshed in batches to stay within rate limits. */
  private refreshSoon(giveaway: Giveaway): void {
    if (this.timers.has(`refresh:${giveaway.id}`)) return;
    this.timers.schedule(`refresh:${giveaway.id}`, COUNT_REFRESH_MS, async () => {
      const fresh = await this.repo.get(giveaway.id);
      if (fresh) await this.render(fresh);
    });
  }

  private async channelOf(giveaway: Giveaway): Promise<TextChannel | null> {
    const channel = this.client?.channels.cache.get(giveaway.channelId) ?? (await this.client?.channels.fetch(giveaway.channelId).catch(() => null));
    return channel?.type === ChannelType.GuildText ? channel : null;
  }

  private async render(giveaway: Giveaway): Promise<void> {
    const channel = await this.channelOf(giveaway);
    if (!channel || !giveaway.messageId) return;
    const message = await channel.messages.fetch(giveaway.messageId).catch(() => null);
    await message?.edit(this.buildMessage(giveaway, await this.repo.countEntries(giveaway.id))).catch(() => undefined);
  }

  async end(id: string, actorId: string | null, options: { reroll?: boolean; count?: number } = {}): Promise<GiveawayResult> {
    const giveaway = await this.repo.get(id);
    if (!giveaway) return { ok: false, message: 'Giveaway not found.' };
    if (options.reroll ? giveaway.status !== 'ENDED' : giveaway.status !== 'ACTIVE') {
      return { ok: false, message: options.reroll ? 'Only ended giveaways can be rerolled.' : 'This giveaway is not active.' };
    }
    const entries = (await this.repo.listEntries(id)).map((entry) => entry.userId);
    const previous = new Set(splitCsv(giveaway.winnerIds));
    const pool = options.reroll ? entries.filter((userId) => !previous.has(userId)) : entries;
    const winners = pickWinners(pool, options.count ?? giveaway.winnerCount);
    const finished = await this.repo.finish(id, 'ENDED', winners, { reroll: options.reroll ?? false });
    if (!finished) return { ok: false, message: 'This giveaway was already finished.' };
    this.timers.cancel(`end:${id}`);
    this.timers.cancel(`refresh:${id}`);
    await this.render(finished);
    const channel = await this.channelOf(finished);
    const text =
      winners.length > 0
        ? `${options.reroll ? 'New winner' : 'Congratulations'} ${winners.map(userMention).join(', ')}! You won **${clip(finished.title, 200)}**.`
        : `The giveaway **${clip(finished.title, 200)}** ended without valid entries.`;
    await channel?.send({ content: text, allowedMentions: { users: winners } }).catch(() => undefined);
    this.logger.info({ giveawayId: id, winners: winners.length, actorId }, 'Giveaway ended');
    return { ok: true, message: text };
  }

  async cancel(id: string, guildId: string): Promise<GiveawayResult> {
    const giveaway = await this.repo.get(id);
    if (!giveaway || giveaway.guildId !== guildId) return { ok: false, message: 'Giveaway not found.' };
    const cancelled = await this.repo.finish(id, 'CANCELLED', []);
    if (!cancelled) return { ok: false, message: 'Only active giveaways can be cancelled.' };
    this.timers.cancel(`end:${id}`);
    await this.render(cancelled);
    return { ok: true, message: `The giveaway **${clip(cancelled.title, 200)}** was cancelled.` };
  }

  list(guildId: string): Promise<Giveaway[]> {
    return this.repo.listByGuild(guildId, 15);
  }

  get(id: string): Promise<Giveaway | null> {
    return this.repo.get(id);
  }

  shutdown(): void {
    this.timers.cancelAll();
  }
}
