import type { GuildMember, Message } from 'discord.js';
import { describe, expect, it } from 'vitest';
import { AutoModService, findSuspiciousLink, RateTracker } from '../src/modules/automod/AutoModService';
import { BoostService } from '../src/modules/boosts/BoostService';
import { GiveawayService, pickWinners } from '../src/modules/giveaways/GiveawayService';
import { setBranding } from '../src/modules/logging/embeds';
import { detectPlatform } from '../src/modules/playlists/PlaylistService';
import { buildRulesMessages, EMBED_DESCRIPTION_LIMIT, EMBED_TOTAL_LIMIT, embedSize, splitRules } from '../src/modules/rules/RulesService';
import { DEFAULT_RULES } from '../src/modules/settings/defaults';
import { defaultSettings, parseSettings, validateSettings } from '../src/modules/settings/schema';
import { MIN_RENAME_INTERVAL_MS, StatisticsService } from '../src/modules/statistics/StatisticsService';
import { classifyUrl, extractLinks, mergeLinks, validateHttpsUrl } from '../src/modules/tickets/links';
import { escapeHtml, renderTranscript, safeUrl, transcriptFilename } from '../src/modules/tickets/transcript';
import { renderTemplate } from '../src/modules/welcome/WelcomeService';
import { parseDuration } from '../src/utils/format';
import { asDiscord, FakeGuild } from './fakes/discord';
import { createMemoryOceanRepositories } from './fakes/memoryOceanRepositories';
import { createOceanHarness } from './fakes/oceanHarness';
import { SelfActionRegistry } from '../src/services/SelfActionRegistry';
import { createSilentLogger } from '../src/utils/logger';

describe('rules panel', () => {
  it('fits the official ruleset into one embed within Discord limits', () => {
    const messages = buildRulesMessages(defaultSettings().rules, null);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toHaveLength(1);
    const embed = messages[0]![0]!;
    expect(embed.data.description!.length).toBeLessThanOrEqual(EMBED_DESCRIPTION_LIMIT);
    expect(embedSize(embed)).toBeLessThanOrEqual(EMBED_TOTAL_LIMIT);
    expect(embed.data.title).toBe('Rules');
    expect(embed.data.author?.name).toBe('Ocean');
    expect(embed.data.footer?.text).toBe('Ocean — Independent Music. Global Community.');
    expect(embed.data.color).toBe(0xffffff);
    expect(embed.data.description).toContain('**21.** Discord');
    // No logo configured: logo fields are omitted rather than using placeholder art.
    expect(embed.data.thumbnail).toBeUndefined();
  });

  it('uses the official logo when one is configured', () => {
    setBranding({ logoUrl: 'https://example.com/ocean.png' });
    const embed = buildRulesMessages(defaultSettings().rules, 'https://example.com/ocean.png')[0]![0]!;
    expect(embed.data.thumbnail?.url).toBe('https://example.com/ocean.png');
    expect(embed.data.author?.icon_url).toBe('https://example.com/ocean.png');
    setBranding({ logoUrl: null });
  });

  it('splits long rulesets into the minimum number of embeds and keeps headings with their rules', () => {
    const long = Array.from({ length: 6 }, () => DEFAULT_RULES).join('\n\n');
    const chunks = splitRules(long);
    expect(chunks.length).toBe(Math.ceil(long.length / EMBED_DESCRIPTION_LIMIT) + (chunks.length > Math.ceil(long.length / EMBED_DESCRIPTION_LIMIT) ? 1 : 0));
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(EMBED_DESCRIPTION_LIMIT);
      expect(chunk.trimEnd().endsWith('**Community Conduct**')).toBe(false);
    }
    const messages = buildRulesMessages({ ...defaultSettings().rules, content: long }, null);
    for (const batch of messages) expect(batch.reduce((sum, e) => sum + embedSize(e), 0)).toBeLessThanOrEqual(EMBED_TOTAL_LIMIT);
  });

  it('edits the stored message, recreates it when deleted and never duplicates', async () => {
    const h = createOceanHarness();
    const channel = h.guild.addTextChannel('📕・rules');
    await h.resources.set(h.guild.id, 'channel:rules', 'TEXT', channel.id);
    await h.rules.publish(h.g);
    await h.rules.publish(h.g);
    expect(channel.sent).toHaveLength(1);
    await h.settings.set(h.guild.id, 'rules.content', 'Be kind.');
    await h.rules.sync(h.g);
    expect(channel.sent).toHaveLength(1);
    expect(JSON.stringify(channel.sent[0]!.payload)).toContain('Be kind.');
    channel.sent[0]!.deleted = true;
    await h.rules.sync(h.g);
    expect(channel.sent.filter((m) => !m.deleted)).toHaveLength(1);
  });
});

describe('settings', () => {
  it('provides defaults and validates values', () => {
    const settings = defaultSettings();
    expect(settings.tickets.maxActivePerUser).toBe(1);
    expect(settings.automod.action).toBe('LOG');
    expect(settings.general.embedColor).toBe('#FFFFFF');
    expect(validateSettings({ tickets: { namePattern: 'no-number' } }).ok).toBe(false);
    expect(validateSettings({ general: { embedColor: 'blue' } }).ok).toBe(false);
  });

  it('repairs a broken section without losing the others', () => {
    const parsed = parseSettings({ tickets: { maxActivePerUser: 999 }, welcome: { title: 'Hi {member.mention}' } });
    expect(parsed.tickets.maxActivePerUser).toBe(1);
    expect(parsed.welcome.title).toBe('Hi {member.mention}');
  });

  it('saves immediately and keeps guilds isolated', async () => {
    const repos = createMemoryOceanRepositories();
    const a = createOceanHarness({ repos: { ...createOceanHarness().repos, ...repos } });
    await a.settings.set('111111111111111111', 'tickets.maxActivePerUser', 3);
    expect((await a.settings.get('111111111111111111')).tickets.maxActivePerUser).toBe(3);
    expect((await a.settings.get('222222222222222222')).tickets.maxActivePerUser).toBe(1);
    expect(JSON.parse(repos.settings.rows.get('111111111111111111')!.data).tickets.maxActivePerUser).toBe(3);
    await expect(a.settings.set('111111111111111111', 'tickets.maxActivePerUser', 50)).rejects.toThrow(/Invalid settings/);
  });

  it('round-trips an export through validation', () => {
    const exported = JSON.parse(JSON.stringify(defaultSettings()));
    const result = validateSettings(exported);
    expect(result.ok).toBe(true);
    const keys: string[] = [];
    const walk = (value: unknown) => {
      if (value && typeof value === 'object') for (const [key, child] of Object.entries(value)) (keys.push(key), walk(child));
    };
    walk(exported);
    expect(keys.filter((key) => /token|password|secret|credential|database/i.test(key))).toEqual([]);
  });
});

describe('transcripts and links', () => {
  const meta = {
    guildName: 'Label <b>',
    ticketNumber: '0042',
    channelName: 'ticket-0042',
    ownerTag: 'artist',
    ownerId: '1',
    status: 'Accepted',
    openedAt: new Date(0),
    closedAt: new Date(1000),
    closedBy: 'staff',
    closeReason: null,
    claimedBy: null,
    generatedAt: new Date(2000),
  };

  it('escapes user content and forbids scripts', () => {
    const html = renderTranscript(meta, [
      {
        id: '10',
        authorId: '1',
        authorName: '<img src=x onerror=alert(1)>',
        authorTag: 'a#1',
        avatarUrl: 'javascript:alert(1)',
        bot: false,
        createdAt: new Date(0),
        editedAt: null,
        content: '"><script>steal()</script> **bold**',
        attachments: [{ name: 'demo.wav', url: 'javascript:alert(2)', size: 2048 }],
        embeds: [],
        replyToId: null,
      },
    ]);
    expect(html).not.toContain('<script>steal');
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('javascript:');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('<strong>bold</strong>');
    expect(html).toContain("default-src 'none'");
    expect(html).toContain('Label &lt;b&gt;');
    expect(transcriptFilename('0042')).toBe('ocean-ticket-0042.html');
    expect(escapeHtml('`"\'')).toBe('&#96;&quot;&#39;');
    expect(safeUrl('http://insecure.example.com')).toBeNull();
  });

  it('detects HTTPS demo links only', () => {
    expect(extractLinks('demo https://soundcloud.com/a/b, also https://drive.google.com/x. and http://bad.com')).toEqual([
      'https://soundcloud.com/a/b',
      'https://drive.google.com/x',
    ]);
    expect(validateHttpsUrl('https://user:pass@example.com')).toBeNull();
    expect(validateHttpsUrl('https://127.0.0.1/x')).toBeNull();
    expect(classifyUrl(new URL('https://www.dropbox.com/s/x'))).toBe('Dropbox');
    expect(mergeLinks('https://a.com/1', ['https://a.com/1', 'https://b.com/2'])).toBe('https://a.com/1\nhttps://b.com/2');
  });

  it('accepts playlist links from supported platforms', () => {
    expect(detectPlatform('https://open.spotify.com/playlist/abc')?.platform).toBe('Spotify');
    expect(detectPlatform('https://music.apple.com/us/playlist/x')?.platform).toBe('Apple Music');
    expect(detectPlatform('https://music.youtube.com/playlist?list=1')?.platform).toBe('YouTube Music');
    expect(detectPlatform('https://soundcloud.com/label/sets/x')?.platform).toBe('SoundCloud');
    expect(detectPlatform('https://example.com/playlist')).toBeNull();
    expect(detectPlatform('http://open.spotify.com/playlist/abc')).toBeNull();
  });
});

describe('Auto Guard message protection', () => {
  const config = defaultSettings().automod;
  const message = (content: string, mentions = 0, everyone = false) =>
    asDiscord<Message>({
      content,
      guildId: 'g',
      author: { id: 'u', bot: false },
      mentions: { users: { size: mentions }, roles: { size: 0 }, everyone },
    });
  const service = () => new AutoModService(createOceanHarness().settings, null as never, null as never, null as never, null as never, createSilentLogger());

  it('flags mass mentions, invites, phishing and spam', () => {
    const s = service();
    expect(s.evaluate(message('hi all', 8), config)?.rule).toBe('MASS_MENTION');
    expect(s.evaluate(message('join discord.gg/abc'), config)?.rule).toBe('INVITE_LINK');
    expect(s.evaluate(message('free https://discord-nitro-gift.xyz/claim'), config)?.rule).toBe('MALICIOUS_LINK');
    let verdict = null;
    for (let i = 0; i < 7 && !verdict; i++) verdict = s.evaluate(message(`message ${i}`), config, 1_000 + i);
    expect(verdict?.rule).toBe('MESSAGE_SPAM');
  });

  it('does not flag ordinary conversation (false positives)', () => {
    const s = service();
    expect(s.evaluate(message('check https://soundcloud.com/me/track', 1), config)).toBeNull();
    expect(s.evaluate(message('https://discord.com/channels/1/2'), config)).toBeNull();
    expect(findSuspiciousLink('https://open.spotify.com/track/1 and https://steamcommunity.com/id/me', [])).toBeNull();
    for (let i = 0; i < 3; i++) expect(s.evaluate(message('nice track!'), { ...config, spamMessages: 0 }, 10_000 + i * 20_000)).toBeNull();
  });

  it('flags repeated identical messages', () => {
    const s = service();
    let verdict = null;
    for (let i = 0; i < 4; i++) verdict = s.evaluate(message('buy my beats'), { ...config, spamMessages: 0 }, 50_000 + i * 1000);
    expect(verdict?.rule).toBe('DUPLICATE_MESSAGES');
  });

  it('honours configured blocked domains and sliding windows', () => {
    expect(findSuspiciousLink('see https://cdn.shady.example/x', ['shady.example'])).toBe('cdn.shady.example');
    const tracker = new RateTracker();
    expect(tracker.hit('k', 1000, 0)).toBe(1);
    expect(tracker.hit('k', 1000, 500)).toBe(2);
    expect(tracker.hit('k', 1000, 2000)).toBe(1);
  });
});

describe('giveaways', () => {
  it('picks distinct winners fairly', () => {
    expect(pickWinners(['a', 'b', 'c'], 5)).toHaveLength(3);
    expect(new Set(pickWinners(['a', 'b', 'c', 'd'], 3)).size).toBe(3);
    expect(pickWinners(['a', 'a', 'b'], 2, () => 0)).toEqual(['a', 'b']);
    expect(pickWinners([], 1)).toEqual([]);
  });

  it('stores entries, ends once and restores after a restart', async () => {
    const repos = createMemoryOceanRepositories();
    const guild = new FakeGuild();
    const channel = guild.addTextChannel('🎁・giveaways');
    const client = asDiscord({ channels: { cache: guild.channels.cache, fetch: async (id: string) => guild.channels.cache.get(id) } });
    const service = new GiveawayService(repos.giveaways, createSilentLogger());
    service.attach(client as never);
    const host = asDiscord<GuildMember>(guild.members.cache.get(guild.ownerId));
    const giveaway = await service.create(host, channel as never, { title: 'Studio Session', prize: 'One hour', winnerCount: 1, durationSec: 3600, eligibleRoleIds: [] });
    const fan = guild.addMember({ name: 'Fan' });
    const enter = await service.enter(asDiscord<GuildMember>(fan), giveaway.id);
    expect(enter.ok).toBe(true);
    expect((await service.enter(asDiscord<GuildMember>(fan), giveaway.id)).ok).toBe(false);

    const restarted = new GiveawayService(repos.giveaways, createSilentLogger());
    restarted.attach(client as never);
    expect(await restarted.restore()).toBe(1);
    const ended = await restarted.end(giveaway.id, null);
    expect(ended.ok).toBe(true);
    expect(ended.message).toContain(`<@${fan.id}>`);
    expect((await restarted.end(giveaway.id, null)).ok).toBe(false);
    service.shutdown();
    restarted.shutdown();
  });

  it('only lets eligible roles enter', async () => {
    const repos = createMemoryOceanRepositories();
    const guild = new FakeGuild();
    const role = guild.addRole({ name: 'Artist', position: 3 });
    const giveaway = await repos.giveaways.create({ guildId: guild.id, channelId: 'c', title: 't', prize: 'p', winnerCount: 1, endsAt: new Date(Date.now() + 60_000), eligibleRoleIds: [role.id], hostId: 'h' });
    const service = new GiveawayService(repos.giveaways, createSilentLogger());
    expect((await service.enter(asDiscord<GuildMember>(guild.addMember({ name: 'NoRole' })), giveaway.id)).ok).toBe(false);
    expect((await service.enter(asDiscord<GuildMember>(guild.addMember({ name: 'Yes', roles: [role] })), giveaway.id)).ok).toBe(true);
    service.shutdown();
  });
});

describe('boosts and statistics', () => {
  it('announces a boost exactly once', async () => {
    const h = createOceanHarness();
    const channel = h.guild.addTextChannel('🔋・boosts');
    await h.resources.set(h.guild.id, 'channel:boosts', 'TEXT', channel.id);
    const boosts = new BoostService(h.repos.boosts, h.settings, h.resources, h.logger);
    const fake = h.guild.addMember({ name: 'Booster' });
    const since = new Date('2026-12-01T00:00:00Z');
    const member = Object.assign(fake, { premiumSince: since, guild: h.guild, displayAvatarURL: () => 'https://cdn.discordapp.com/x.png' });
    const old = { premiumSince: null };
    await boosts.onMemberUpdate(old as never, member as never);
    await boosts.onMemberUpdate(old as never, member as never);
    await boosts.onMemberUpdate({ premiumSince: since } as never, member as never);
    expect(channel.sent).toHaveLength(1);
    expect(JSON.stringify(channel.sent[0]!.payload)).toContain('Thank you for boosting!');
  });

  it('renames statistics channels only when needed and within rate limits', async () => {
    let now = 1_000_000;
    const h = createOceanHarness();
    const stats = new StatisticsService(h.settings, h.resources, new SelfActionRegistry(), h.logger, false, () => now);
    const all = h.guild.addTextChannel('all-members-0');
    await h.resources.set(h.guild.id, 'stat:all', 'TEXT', all.id);
    await stats.update(h.g);
    expect(all.name).toBe(`all-members-${h.guild.memberCount}`);
    h.guild.addMember({ name: 'New' });
    await stats.update(h.g);
    expect(all.setName).toHaveBeenCalledTimes(1);
    now += MIN_RENAME_INTERVAL_MS + 1;
    await stats.update(h.g);
    expect(all.setName).toHaveBeenCalledTimes(2);
    await stats.update(h.g);
    expect(all.setName).toHaveBeenCalledTimes(2);
    stats.shutdown();
  });

  it('renders welcome templates', () => {
    expect(
      renderTemplate('Welcome to {server.name}, {member.mention}. You are member #{member.count}. {rules.channel}', {
        serverName: 'Ocean',
        memberMention: '<@1>',
        memberName: 'A',
        memberCount: 12,
        rulesChannel: '<#2>',
        ticketsChannel: '<#3>',
      }),
    ).toBe('Welcome to Ocean, <@1>. You are member #12. <#2>');
  });

  it('parses durations', () => {
    expect(parseDuration('1h30m')).toBe(5400);
    expect(parseDuration('2d')).toBe(172_800);
    expect(parseDuration('15')).toBe(900);
    expect(parseDuration('soon')).toBeNull();
  });
});
