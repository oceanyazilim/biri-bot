import { ChannelType, EmbedBuilder, type Guild, type TextChannel } from 'discord.js';
import { BOT_NAME, COLORS } from '../../config/constants';
import type { Logger } from '../../utils/logger';
import { brandLogo, parseHexColor } from '../logging/embeds';
import type { ResourceService, SettingsService } from '../settings/SettingsService';
import type { GuildSettingsData } from '../settings/schema';

export const EMBED_DESCRIPTION_LIMIT = 4096;
export const EMBED_TOTAL_LIMIT = 6000;
export const EMBEDS_PER_MESSAGE = 10;
const MESSAGE_KEY = 'message:rules';

/**
 * Splits rules into description chunks of at most `limit` characters. Paragraphs
 * are never cut; a bold section heading always stays with the paragraph after it.
 * A single paragraph longer than the limit is split on line breaks, then words.
 */
export function splitRules(content: string, limit = EMBED_DESCRIPTION_LIMIT): string[] {
  const paragraphs = content.replace(/\r\n/g, '\n').split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  // Glue headings ("**Section**") to the next paragraph.
  const blocks: string[] = [];
  for (let i = 0; i < paragraphs.length; i++) {
    const paragraph = paragraphs[i] as string;
    const isHeading = /^\*\*[^*]+\*\*$/.test(paragraph) && !/^\*\*\d+\.\*\*/.test(paragraph);
    if (isHeading && i + 1 < paragraphs.length) {
      blocks.push(`${paragraph}\n\n${paragraphs[++i] as string}`);
    } else blocks.push(paragraph);
  }

  const pieces = blocks.flatMap((block) => (block.length <= limit ? [block] : hardSplit(block, limit)));
  const chunks: string[] = [];
  let current = '';
  for (const piece of pieces) {
    const next = current ? `${current}\n\n${piece}` : piece;
    if (next.length <= limit) current = next;
    else {
      if (current) chunks.push(current);
      current = piece;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

function hardSplit(block: string, limit: number): string[] {
  const out: string[] = [];
  let current = '';
  for (const word of block.split(/(\s+)/)) {
    if ((current + word).length > limit) {
      if (current.trim()) out.push(current.trim());
      current = word.length > limit ? word.slice(0, limit) : word;
    } else current += word;
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

/**
 * Builds the rules panel: author, title and thumbnail on the first embed, footer on
 * the last, white accent. Returns one entry per message; each message stays within
 * Discord's 10-embed and 6,000-character limits.
 */
export function buildRulesMessages(rules: GuildSettingsData['rules'], logoUrl: string | null): EmbedBuilder[][] {
  const color = parseHexColor(rules.color) ?? COLORS.primary;
  const logo = rules.showLogo ? logoUrl : null;
  const titleLength = rules.title.length;
  const footerLength = rules.footer.length;
  // Leave room for the title/author/footer that share the 6,000-character budget.
  const chunks = splitRules(rules.content, Math.min(EMBED_DESCRIPTION_LIMIT, EMBED_TOTAL_LIMIT - titleLength - footerLength - BOT_NAME.length - 16));
  const embeds = chunks.map((chunk, index) => {
    const embed = new EmbedBuilder().setColor(color).setDescription(chunk);
    if (index === 0) {
      embed.setAuthor(logo ? { name: BOT_NAME, iconURL: logo } : { name: BOT_NAME }).setTitle(rules.title);
      if (logo) embed.setThumbnail(logo);
    }
    if (index === chunks.length - 1 && rules.footer) embed.setFooter(logo ? { text: rules.footer, iconURL: logo } : { text: rules.footer });
    return embed;
  });

  const messages: EmbedBuilder[][] = [];
  let batch: EmbedBuilder[] = [];
  let size = 0;
  for (const embed of embeds) {
    const length = embedSize(embed);
    if (batch.length > 0 && (size + length > EMBED_TOTAL_LIMIT || batch.length >= EMBEDS_PER_MESSAGE)) {
      messages.push(batch);
      batch = [];
      size = 0;
    }
    batch.push(embed);
    size += length;
  }
  if (batch.length > 0) messages.push(batch);
  return messages;
}

export function embedSize(embed: EmbedBuilder): number {
  const data = embed.data;
  return (data.title?.length ?? 0) + (data.description?.length ?? 0) + (data.footer?.text.length ?? 0) + (data.author?.name.length ?? 0);
}

/**
 * Publishes and maintains the rules panel. Only messages Ocean stored itself are
 * ever edited or removed; third-party rules panels are never touched.
 */
export class RulesService {
  constructor(
    private readonly settings: SettingsService,
    private readonly resources: ResourceService,
    private readonly logger: Logger,
  ) {}

  async preview(guildId: string): Promise<EmbedBuilder[][]> {
    return buildRulesMessages((await this.settings.get(guildId)).rules, brandLogo());
  }

  private async channel(guild: Guild, channelId?: string): Promise<TextChannel> {
    const id = channelId ?? (await this.resources.id(guild.id, 'channel:rules'));
    if (!id) throw new Error('No rules channel is configured. Run /auto-setup or /rules settings.');
    const channel = guild.channels.cache.get(id) ?? (await guild.channels.fetch(id).catch(() => null));
    if (!channel || channel.type !== ChannelType.GuildText) throw new Error('The rules channel no longer exists. Run /setup repair.');
    return channel;
  }

  private messageKey(index: number): string {
    return index === 0 ? MESSAGE_KEY : `${MESSAGE_KEY}:${index + 1}`;
  }

  /**
   * Edits the stored rules message(s) in place, or sends new ones when they are
   * missing (e.g. deleted). Surplus messages from a previously longer ruleset are
   * removed. Returns a short status line.
   */
  async publish(guild: Guild, options: { channelId?: string } = {}): Promise<string> {
    const settings = await this.settings.get(guild.id);
    const channel = await this.channel(guild, options.channelId);
    if (options.channelId) await this.resources.set(guild.id, 'channel:rules', 'TEXT', channel.id);
    const messages = buildRulesMessages(settings.rules, brandLogo());
    let created = 0;
    let updated = 0;
    for (let index = 0; index < messages.length; index++) {
      const key = this.messageKey(index);
      const stored = await this.resources.get(guild.id, key);
      const payload = { embeds: messages[index] as EmbedBuilder[], allowedMentions: { parse: [] as [] } };
      const existing = stored?.channelId === channel.id ? await channel.messages.fetch(stored.discordId).catch(() => null) : null;
      if (existing && existing.author.id === guild.client.user.id) {
        await existing.edit(payload);
        updated++;
      } else {
        const sent = await channel.send(payload);
        await this.resources.set(guild.id, key, 'MESSAGE', sent.id, channel.id);
        created++;
      }
    }
    // Remove Ocean's own leftover messages when the ruleset got shorter.
    for (let index = messages.length; index < EMBEDS_PER_MESSAGE; index++) {
      const key = this.messageKey(index);
      const stored = await this.resources.get(guild.id, key);
      if (!stored) continue;
      const leftover = stored.channelId ? await channel.messages.fetch(stored.discordId).catch(() => null) : null;
      if (leftover?.author.id === guild.client.user.id) await leftover.delete().catch(() => undefined);
      await this.resources.remove(guild.id, key);
    }
    this.logger.debug({ guildId: guild.id, created, updated }, 'Rules panel synchronised');
    return created > 0 && updated === 0 ? `Rules published in <#${channel.id}>` : `Rules updated in <#${channel.id}>`;
  }

  /** `/rules sync`: re-publishes from stored content, recreating a deleted message. */
  sync(guild: Guild): Promise<string> {
    return this.publish(guild);
  }
}
