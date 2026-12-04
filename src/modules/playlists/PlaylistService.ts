import { ChannelType, type Guild } from 'discord.js';
import { COLORS } from '../../config/constants';
import type { Playlist, PlaylistRepository } from '../../database/repositories/oceanTypes';
import { clip } from '../../utils/format';
import type { Logger } from '../../utils/logger';
import { brandEmbed } from '../logging/embeds';
import type { ResourceService } from '../settings/SettingsService';
import { validateHttpsUrl } from '../tickets/links';

const PLATFORMS: Array<[string, RegExp]> = [
  ['Spotify', /(^|\.)open\.spotify\.com$|(^|\.)spotify\.link$/],
  ['Apple Music', /(^|\.)music\.apple\.com$/],
  ['YouTube Music', /(^|\.)music\.youtube\.com$/],
  ['YouTube', /(^|\.)youtube\.com$|(^|\.)youtu\.be$/],
  ['SoundCloud', /(^|\.)soundcloud\.com$/],
  ['Deezer', /(^|\.)deezer\.com$|(^|\.)deezer\.page\.link$/],
  ['TIDAL', /(^|\.)tidal\.com$/],
  ['Amazon Music', /(^|\.)music\.amazon\.[a-z.]+$/],
  ['Bandcamp', /(^|\.)bandcamp\.com$/],
  ['Audiomack', /(^|\.)audiomack\.com$/],
];

/** Accepts HTTPS links from known music platforms only. */
export function detectPlatform(raw: string): { url: string; platform: string } | null {
  const url = validateHttpsUrl(raw);
  if (!url) return null;
  const host = url.hostname.toLowerCase();
  for (const [platform, pattern] of PLATFORMS) if (pattern.test(host)) return { url: url.toString(), platform };
  return null;
}

export const SUPPORTED_PLAYLIST_PLATFORMS = PLATFORMS.map(([name]) => name);

/**
 * Official playlist sharing. Ocean only posts links; it never plays, streams or
 * interacts with the platforms in any way.
 */
export class PlaylistService {
  constructor(
    private readonly repo: PlaylistRepository,
    private readonly resources: ResourceService,
    private readonly logger: Logger,
  ) {}

  embed(playlist: Playlist) {
    const embed = brandEmbed(COLORS.primary, 'Playlists').setTitle(clip(playlist.title, 256)).setURL(playlist.url).addFields({ name: 'Platform', value: playlist.platform, inline: true });
    if (playlist.description) embed.setDescription(clip(playlist.description, 2000));
    return embed;
  }

  private async channel(guild: Guild) {
    const id = await this.resources.id(guild.id, 'channel:playlists');
    const channel = id ? guild.channels.cache.get(id) : undefined;
    return channel?.type === ChannelType.GuildText ? channel : null;
  }

  async add(guild: Guild, addedById: string, input: { title: string; url: string; description: string | null }): Promise<{ ok: boolean; message: string }> {
    const detected = detectPlatform(input.url);
    if (!detected) return { ok: false, message: `Use an HTTPS link from a supported platform: ${SUPPORTED_PLAYLIST_PLATFORMS.join(', ')}.` };
    const playlist = await this.repo.create({
      guildId: guild.id,
      title: clip(input.title.trim(), 200),
      url: detected.url,
      platform: detected.platform,
      description: input.description ? clip(input.description.trim(), 1000) : null,
      addedById,
    });
    if (!playlist) return { ok: false, message: 'This playlist has already been added.' };
    const channel = await this.channel(guild);
    if (channel) {
      const message = await channel.send({ embeds: [this.embed(playlist)], allowedMentions: { parse: [] } }).catch((error: unknown) => {
        this.logger.warn({ err: error, guildId: guild.id }, 'Playlist could not be posted');
        return null;
      });
      if (message) await this.repo.setMessage(playlist.id, channel.id, message.id);
    }
    return { ok: true, message: `**${playlist.title}** (${playlist.platform}) was added${channel ? ` and posted in <#${channel.id}>` : ''}.` };
  }

  async remove(guild: Guild, id: string): Promise<{ ok: boolean; message: string }> {
    const playlist = await this.repo.get(guild.id, id);
    if (!playlist) return { ok: false, message: 'Playlist not found.' };
    if (playlist.channelId && playlist.messageId) {
      const channel = guild.channels.cache.get(playlist.channelId);
      if (channel?.type === ChannelType.GuildText) {
        const message = await channel.messages.fetch(playlist.messageId).catch(() => null);
        await message?.delete().catch(() => undefined);
      }
    }
    await this.repo.remove(guild.id, id);
    return { ok: true, message: `**${playlist.title}** was removed.` };
  }

  list(guildId: string) {
    return this.repo.list(guildId);
  }

  /** A single overview embed listing every playlist. */
  async panel(guild: Guild) {
    const playlists = await this.repo.list(guild.id);
    return brandEmbed(COLORS.primary, 'Playlists')
      .setTitle('Playlists')
      .setDescription(
        playlists.length > 0
          ? clip(playlists.map((p) => `**[${p.title.replace(/[[\]]/g, '')}](${p.url})** — ${p.platform}`).join('\n'), 4000)
          : 'No playlists have been added yet.',
      );
  }

  async publishPanel(guild: Guild, channelId?: string): Promise<string> {
    const channel = channelId ? guild.channels.cache.get(channelId) : await this.channel(guild);
    if (!channel || channel.type !== ChannelType.GuildText) throw new Error('No playlist channel is configured.');
    const payload = { embeds: [await this.panel(guild)], allowedMentions: { parse: [] as [] } };
    const stored = await this.resources.get(guild.id, 'message:playlist-panel');
    const existing = stored?.channelId === channel.id ? await channel.messages.fetch(stored.discordId).catch(() => null) : null;
    const message = existing ? await existing.edit(payload) : await channel.send(payload);
    await this.resources.set(guild.id, 'message:playlist-panel', 'MESSAGE', message.id, channel.id);
    return existing ? `Playlist panel updated in <#${channel.id}>` : `Playlist panel published in <#${channel.id}>`;
  }
}
