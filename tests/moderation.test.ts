import { AuditLogEvent, Collection, GatewayIntentBits, PermissionFlagsBits, type AutocompleteInteraction, type ChatInputCommandInteraction, type GuildMember, type Message } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';
import type { App } from '../src/core/App';
import { ModerationService, type ModerationAction, type NukeableChannel } from '../src/modules/moderation/ModerationService';
import banCommand from '../src/commands/moderation/ban';
import kickCommand from '../src/commands/moderation/kick';
import unbanCommand, { forgetBans } from '../src/commands/moderation/unban';
import { loadEnv } from '../src/config/env';
import { gatewayIntents } from '../src/core/createApp';
import { buildEventList } from '../src/events';
import { handlePrefixMessage } from '../src/modules/moderation/prefixCommands';
import { parsePrefixCommand } from '../src/modules/moderation/prefixParser';
import { YargiService } from '../src/modules/moderation/YargiService';
import { defaultSettings } from '../src/modules/settings/schema';
import { CooldownService } from '../src/services/CooldownService';
import { createSilentLogger } from '../src/utils/logger';
import type { Guild } from 'discord.js';
import { asDiscord, BOT_ID, nextSnowflake, type FakeMember, type FakeTextChannel } from './fakes/discord';
import { createGuardHarness, type GuardHarnessOptions } from './fakes/guardHarness';

async function modHarness(options: GuardHarnessOptions = {}) {
  const h = await createGuardHarness(options);
  const moderation = new ModerationService(h.processor, createSilentLogger(), h.selfActions);
  const modRole = h.guild.addRole({ name: 'Moderator', position: 15, permissions: PermissionFlagsBits.BanMembers | PermissionFlagsBits.KickMembers });
  const moderator = h.guild.addMember({ name: 'Moderator', roles: [modRole] });
  const victim = h.guild.addMember({ name: 'Victim', roles: [h.memberRole] });
  const run = (action: ModerationAction, targetId: string, by: FakeMember = moderator, reason: string | null = 'rule violation') =>
    moderation.execute({ action, guild: h.discordGuild, moderator: asDiscord<GuildMember>(by), targetId, reason, invocationId: nextSnowflake() });
  return { ...h, moderation, modRole, moderator, victim, run };
}

describe('ban / kick', () => {
  it('bans a member with an attributable audit reason', async () => {
    const h = await modHarness();
    const result = await h.run('BAN', h.victim.id);
    expect(result.ok).toBe(true);
    expect(h.guild.bans.create).toHaveBeenCalledWith(h.victim.id, { reason: expect.stringContaining(`Moderator#0 (${h.moderator.id}): rule violation`), deleteMessageSeconds: 0 });
    expect(h.victim.send).toHaveBeenCalledWith(expect.stringContaining(`You have been banned from **${h.guild.name}**.\nReason: rule violation`));
  });

  it('kicks a member from the server', async () => {
    const h = await modHarness();
    expect((await h.run('KICK', h.victim.id)).ok).toBe(true);
    expect(h.victim.kick).toHaveBeenCalledTimes(1);
    expect(h.guild.bans.create).not.toHaveBeenCalled();
  });

  it('can ban a user who is not in the server by id', async () => {
    const h = await modHarness();
    const outsider = nextSnowflake();
    expect((await h.run('BAN', outsider)).ok).toBe(true);
    expect(h.guild.bannedIds.has(outsider)).toBe(true);
    expect((await h.run('KICK', nextSnowflake())).ok).toBe(false);
  });

  it('requires the matching permission', async () => {
    const h = await modHarness();
    const regular = h.guild.addMember({ name: 'Regular' });
    const ban = await h.run('BAN', h.victim.id, regular);
    expect(ban).toMatchObject({ ok: false });
    expect(ban.message).toContain('Ban Members');
    expect(h.guild.bans.create).not.toHaveBeenCalled();
  });

  it('enforces role hierarchy, self, owner and bot protection', async () => {
    const h = await modHarness();
    const peer = h.guild.addMember({ name: 'Peer', roles: [h.modRole] });
    expect((await h.run('BAN', peer.id)).ok).toBe(false); // same level
    expect((await h.run('BAN', h.attacker.id)).ok).toBe(false); // higher (admin role at 20)
    expect((await h.run('BAN', h.moderator.id)).ok).toBe(false);
    expect((await h.run('BAN', h.guild.ownerId)).ok).toBe(false);
    expect((await h.run('KICK', BOT_ID)).ok).toBe(false);
    expect(h.guild.bans.create).not.toHaveBeenCalled();
  });

  it('refuses to moderate administrators unless the server owner asks', async () => {
    const h = await modHarness();
    const adminRole = h.guild.addRole({ name: 'Staff Admin', position: 5, permissions: PermissionFlagsBits.Administrator });
    const admin = h.guild.addMember({ name: 'Admin', roles: [adminRole] });
    expect(await h.run('BAN', admin.id)).toMatchObject({ ok: false, message: 'You cannot moderate a server administrator.' });
    expect(await h.run('KICK', admin.id)).toMatchObject({ ok: false, message: 'You cannot moderate a server administrator.' });
    expect(h.guild.bans.create).not.toHaveBeenCalled();
    expect(admin.kick).not.toHaveBeenCalled();

    const owner = h.guild.members.cache.get(h.guild.ownerId)!;
    expect((await h.run('BAN', admin.id, owner)).ok).toBe(true);
  });

  it('refuses targets above Ocean even for the owner', async () => {
    const h = await modHarness();
    const top = h.guild.addRole({ name: 'Top', position: 70 });
    const high = h.guild.addMember({ name: 'High', roles: [top] });
    const owner = h.guild.members.cache.get(h.guild.ownerId)!;
    const result = await h.run('BAN', high.id, owner);
    expect(result.ok).toBe(false);
    expect(result.message).toContain('Move the Ocean role higher');
  });

  it('reports a missing bot permission', async () => {
    const h = await modHarness();
    h.guild.botRole.permissions.bitfield &= ~PermissionFlagsBits.BanMembers;
    h.guild.botRole.permissions.bitfield &= ~PermissionFlagsBits.Administrator;
    const result = await h.run('BAN', h.victim.id);
    expect(result.message).toContain('Ocean is missing the **Ban Members** permission');
  });
});

describe('unban', () => {
  it('lifts an existing ban with an attributable reason', async () => {
    const h = await modHarness();
    expect((await h.run('BAN', h.victim.id)).ok).toBe(true);
    const result = await h.run('UNBAN', h.victim.id, h.moderator, 'appeal accepted');
    expect(result.ok).toBe(true);
    expect(h.guild.bans.remove).toHaveBeenCalledWith(h.victim.id, expect.stringContaining(`(${h.moderator.id}): appeal accepted`));
    expect(h.guild.bannedIds.has(h.victim.id)).toBe(false);
  });

  it('reports users who are not banned', async () => {
    const h = await modHarness();
    const result = await h.run('UNBAN', nextSnowflake());
    expect(result).toMatchObject({ ok: false });
    expect(result.message).toContain('is not banned');
  });

  it('requires Ban Members and is not counted by Guard', async () => {
    const h = await modHarness({ mode: 'ACTIVE' });
    const regular = h.guild.addMember({ name: 'Regular' });
    expect((await h.run('UNBAN', h.victim.id, regular)).message).toContain('Ban Members');

    const ids = Array.from({ length: 5 }, () => nextSnowflake());
    for (const id of ids) h.guild.bannedIds.add(id);
    for (const id of ids) expect((await h.run('UNBAN', id)).ok).toBe(true);
    expect(h.repos.guard.events).toHaveLength(0);
    expect(h.repos.guard.incidents).toHaveLength(0);
  });
});

describe('Guard sees bot-proxied moderation', () => {
  it('blocks the ban that completes a mass-ban burst and strips the moderator', async () => {
    const h = await modHarness({ mode: 'ACTIVE' });
    h.guild.botRole.permissions.bitfield |= PermissionFlagsBits.BanMembers;
    const targets = Array.from({ length: 3 }, (_, i) => h.guild.addMember({ name: `Target${i}` }));
    const results = [];
    for (const target of targets) results.push(await h.run('BAN', target.id));

    expect(results.map((r) => r.ok)).toEqual([true, true, false]);
    expect(results[2]?.blockedByGuard).toBe(true);
    expect(h.guild.bans.create).toHaveBeenCalledTimes(2);
    const incident = h.repos.guard.incidents[0]!;
    expect(incident).toMatchObject({ executorId: h.moderator.id, module: 'MEMBER_BAN', actionTaken: 'ROLES_STRIPPED' });
    expect(h.moderator.roles.cache.size).toBe(0);
    // With the role gone, further bans are refused by the permission check.
    expect((await h.run('BAN', h.victim.id)).ok).toBe(false);
  });

  it('ALERT mode records the burst but does not block moderators', async () => {
    const h = await modHarness({ mode: 'ALERT' });
    h.guild.botRole.permissions.bitfield |= PermissionFlagsBits.BanMembers;
    for (let i = 0; i < 3; i++) expect((await h.run('BAN', h.guild.addMember({ name: `H${i}` }).id)).ok).toBe(true);
    expect(h.repos.guard.incidents[0]).toMatchObject({ executorId: h.moderator.id, actionTaken: 'ALERTED' });
  });

  it('trusted moderators are logged but never blocked', async () => {
    const h = await modHarness({ mode: 'ACTIVE' });
    h.guild.botRole.permissions.bitfield |= PermissionFlagsBits.BanMembers;
    await h.trust.add(h.guild.id, h.moderator.id, 'USER', h.guild.ownerId, null);
    for (let i = 0; i < 4; i++) expect((await h.run('BAN', h.guild.addMember({ name: `H${i}` }).id)).ok).toBe(true);
    expect(h.repos.guard.events.filter((e) => e.executorId === h.moderator.id)).toHaveLength(4);
  });
});

describe('slash commands', () => {
  async function slashHarness() {
    const h = await modHarness();
    const yargi = new YargiService(h.repos.yargi, createSilentLogger());
    const app = asDiscord<App>({ moderation: h.moderation, yargi, settings: { get: async () => defaultSettings() } });
    const invoke = async (command: typeof banCommand, options: Record<string, unknown>) => {
      const interaction = {
        id: nextSnowflake(),
        guild: h.guild,
        guildId: h.guild.id,
        member: h.moderator,
        deferReply: vi.fn(async () => undefined),
        editReply: vi.fn(async () => undefined),
        reply: vi.fn(async () => undefined),
        deferred: false,
        replied: false,
        options: {
          getUser: (name: string) => (options[name] ? { id: options[name] } : null),
          getString: (name: string) => (options[name] as string | undefined) ?? null,
          getInteger: (name: string) => (options[name] as number | undefined) ?? null,
        },
      };
      let thrown: unknown = null;
      await command.execute(asDiscord<ChatInputCommandInteraction<'cached'>>(interaction), app).catch((error: unknown) => {
        thrown = error;
      });
      return { interaction, thrown, text: JSON.stringify(interaction.editReply.mock.calls) };
    };
    return { ...h, yargi, invoke };
  }

  it('are registered with permission-gated menus', () => {
    const json = [banCommand, kickCommand, unbanCommand].map((c) => c.data.toJSON());
    expect(json.map((c) => c.name)).toEqual(['ban', 'kick', 'unban']);
    expect(json[0]!.default_member_permissions).toBe(PermissionFlagsBits.BanMembers.toString());
    expect(json[1]!.default_member_permissions).toBe(PermissionFlagsBits.KickMembers.toString());
    expect(JSON.stringify(json[0])).toContain('delete-messages');
    expect(JSON.stringify(json[2])).toContain('"autocomplete":true');
  });

  it('/ban bans privately and passes the message deletion window', async () => {
    const h = await slashHarness();
    const { interaction, thrown, text } = await h.invoke(banCommand, { user: h.victim.id, reason: 'spam', 'delete-messages': 86_400 });
    expect(thrown).toBeNull();
    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: 64 });
    expect(h.guild.bans.create).toHaveBeenCalledWith(h.victim.id, { reason: expect.stringContaining('spam'), deleteMessageSeconds: 86_400 });
    expect(text).toContain('User Banned');
  });

  it('/kick explains refusals and marks them as handled', async () => {
    const h = await slashHarness();
    const { thrown, text } = await h.invoke(kickCommand, { user: h.guild.ownerId });
    expect(text).toContain('You cannot kick the server owner.');
    expect(thrown).toMatchObject({ handled: true });
  });

  it('/unban accepts an id or mention and rejects free text', async () => {
    const h = await slashHarness();
    h.guild.bannedIds.add(h.victim.id);
    expect((await h.invoke(unbanCommand, { user: `<@${h.victim.id}>` })).text).toContain('Ban Lifted');
    const bad = await h.invoke(unbanCommand, { user: 'someone' });
    expect(bad.interaction.reply).toHaveBeenCalled();
    expect(h.guild.bans.remove).toHaveBeenCalledTimes(1);
  });

  it('/unban autocompletes from the ban list', async () => {
    const h = await modHarness();
    const bans = new Collection([
      ['300000000000000001', { user: { id: '300000000000000001', tag: 'Spammer#0' }, reason: 'spam' }],
      ['300000000000000002', { user: { id: '300000000000000002', tag: 'Troll#0' }, reason: null }],
    ]);
    const guild = { id: nextSnowflake(), bans: { fetch: vi.fn(async () => bans) } };
    const respond = vi.fn(async () => undefined);
    const ask = (focused: string) =>
      unbanCommand.autocomplete!(asDiscord<AutocompleteInteraction<'cached'>>({ guild, options: { getFocused: () => focused }, respond }), asDiscord<App>({}));

    await ask('troll');
    expect(respond).toHaveBeenLastCalledWith([{ name: 'Troll#0 (300000000000000002)', value: '300000000000000002' }]);
    await ask('');
    expect((respond.mock.calls.at(-1) as unknown[])[0]).toHaveLength(2);
    expect(guild.bans.fetch).toHaveBeenCalledTimes(1); // cached between keystrokes
    forgetBans(guild.id);
    await ask('spammer');
    expect(guild.bans.fetch).toHaveBeenCalledTimes(2);
    void h;
  });
});

describe('nuke', () => {
  async function nukeHarness(options: GuardHarnessOptions = {}) {
    const h = await modHarness(options);
    h.modRole.permissions.bitfield |= PermissionFlagsBits.ManageChannels;
    const nuke = (channel: FakeTextChannel, by: FakeMember = h.moderator) =>
      h.moderation.nuke({ guild: h.discordGuild, moderator: asDiscord<GuildMember>(by), channel: asDiscord<NukeableChannel>(channel), reason: 'spam', invocationId: nextSnowflake() });
    return { ...h, nuke };
  }

  it('recreates the channel in place and deletes the original', async () => {
    const h = await nukeHarness();
    const channel = h.guild.addTextChannel('general-chat');
    channel.rawPosition = 4;
    const result = await h.nuke(channel);
    expect(result.ok).toBe(true);
    expect(channel.delete).toHaveBeenCalledWith(expect.stringContaining(`(${h.moderator.id}): spam`));
    expect(h.guild.channels.cache.has(channel.id)).toBe(false);
    const fresh = h.guild.channels.cache.get(result.channel!.id) as FakeTextChannel;
    expect(fresh.name).toBe('general-chat');
    expect(fresh.rawPosition).toBe(4);
    expect(fresh.sent).toHaveLength(1);
    expect(h.selfActions.isSelfAction(h.guild.id, 'CHANNEL_DELETE', channel.id)).toBe(true);
  });

  it('requires Manage Channels', async () => {
    const h = await nukeHarness();
    const channel = h.guild.addTextChannel('general-chat');
    const result = await h.nuke(channel, h.victim);
    expect(result.message).toContain('Manage Channels');
    expect(channel.clone).not.toHaveBeenCalled();
  });

  it('removes the copy when the original cannot be deleted', async () => {
    const h = await nukeHarness();
    const channel = h.guild.addTextChannel('general-chat');
    channel.delete.mockRejectedValueOnce(new Error('Missing Permissions'));
    const result = await h.nuke(channel);
    expect(result.ok).toBe(false);
    expect([...h.guild.channels.cache.values()].filter((c) => c.name === 'general-chat')).toHaveLength(1);
  });

  it('counts as channel deletion for Guard and blocks a mass nuke', async () => {
    const h = await nukeHarness({ mode: 'ACTIVE' });
    const channels = Array.from({ length: 5 }, (_, i) => h.guild.addTextChannel(`channel-${i}`));
    const results = [];
    for (const channel of channels) results.push(await h.nuke(channel));
    expect(results.map((r) => r.ok)).toEqual([true, true, true, true, false]);
    expect(results[4]?.blockedByGuard).toBe(true);
    expect(h.repos.guard.incidents[0]).toMatchObject({ executorId: h.moderator.id, module: 'CHANNEL_DELETE', actionTaken: 'ROLES_STRIPPED' });
    expect(h.guild.channels.cache.has(channels[4]!.id)).toBe(true);
  });
});

async function prefixHarness(options: GuardHarnessOptions = {}) {
  const h = await modHarness(options);
  const logs: Array<{ kind: string; embed: { title?: string; description?: string; footer?: { text: string } } }> = [];
  h.moderation.setLogSink((_guildId, embed, kind) => logs.push({ kind, embed: embed.toJSON() }));
  const audit: Array<{ command: string; success: boolean; options: string }> = [];
  const cooldowns = new CooldownService();
  const env = { PREFIX: '.', PERMABAN_ALLOWED_USER_IDS: [] as string[] };
  const yargi = new YargiService(h.repos.yargi, createSilentLogger());
  yargi.setLogSink((_guildId, embed) => logs.push({ kind: 'MEMBER', embed: embed.toJSON() }));
  const app = asDiscord<App>({
    env,
    yargi,
    moderation: h.moderation,
    cooldowns,
    health: { increment: vi.fn() },
    logger: createSilentLogger(),
    repos: { commandAudit: { record: vi.fn(async (entry: (typeof audit)[number]) => void audit.push(entry)) } },
  });
  const say = async (content: string, by: FakeMember = h.moderator) => {
    const reply = vi.fn(async (_payload: unknown) => undefined);
    const message = { id: nextSnowflake(), content, guild: h.guild, guildId: h.guild.id, member: by, author: by.user, reply };
    await handlePrefixMessage(app, asDiscord<Message<true>>(message));
    return { reply, text: JSON.stringify(reply.mock.calls) };
  };
  /** A second moderator, so consecutive commands are not stopped by the per-user cooldown. */
  const colleague = h.guild.addMember({ name: 'Colleague', roles: [h.modRole] });
  env.PERMABAN_ALLOWED_USER_IDS.push(h.moderator.id, colleague.id, h.guild.ownerId);
  return { ...h, env, yargi, logs, audit, say, colleague };
}

describe('prefix commands (.permaban / .unpermaban)', () => {
  it('parses names case-insensitively', () => {
    expect(parsePrefixCommand('.permaban 123 posted spam', '.')).toEqual({ name: 'permaban', args: ['123', 'posted', 'spam'] });
    expect(parsePrefixCommand('.PERMABAN 123', '.')?.name).toBe('permaban');
    expect(parsePrefixCommand('.UnPermaban 123', '.')?.name).toBe('unpermaban');
    expect(parsePrefixCommand('. permaban 123', '.')).toBeNull();
    expect(parsePrefixCommand('permaban 123', '.')).toBeNull();
    expect(parsePrefixCommand('.', '.')).toBeNull();
  });

  it('.permaban bans by id with a reason and logs who, why and how', async () => {
    const h = await prefixHarness();
    const { text } = await h.say(`.permaban ${h.victim.id} spam and abuse`);
    expect(text).toContain('User Permanently Banned');
    expect(h.guild.bans.create).toHaveBeenCalledWith(h.victim.id, { reason: expect.stringContaining(`(${h.moderator.id}): spam and abuse`), deleteMessageSeconds: 0 });
    expect(h.logs).toHaveLength(1);
    expect(h.logs[0]!.embed.description).toContain(`<@${h.victim.id}> \`Victim#0\` (\`${h.victim.id}\`)`);
    expect(h.logs[0]!.embed.description).toContain('**Reason:** spam and abuse');
    expect(h.logs[0]!.embed.footer?.text).toContain('.permaban');
    expect(h.audit[0]).toMatchObject({ command: '.permaban', success: true });
  });

  it('.permaban works without a reason and for users outside the server', async () => {
    const h = await prefixHarness();
    const outsider = nextSnowflake();
    const { text } = await h.say(`.PERMABAN ${outsider}`);
    expect(text).toContain('User Permanently Banned');
    expect(h.guild.bannedIds.has(outsider)).toBe(true);
    expect(h.logs[0]!.embed.description).toContain('**Reason:** Not specified');
    expect(h.logs[0]!.embed.description).toContain('was not in the server');
  });

  it('drops the old Turkish command names', async () => {
    const h = await prefixHarness();
    for (const old of ['.yargi', '.yargı', '.unyargı', '.yargılar', '.şüpheli', '.sese-cek']) {
      expect((await h.say(`${old} ${h.victim.id}`)).reply).not.toHaveBeenCalled();
    }
    expect(h.guild.bans.create).not.toHaveBeenCalled();
    expect(h.audit).toHaveLength(0);
  });

  it('.unpermaban lifts the ban, with or without a reason, and shows the original ban reason', async () => {
    const h = await prefixHarness();
    await h.say(`.permaban ${h.victim.id} spam`);
    const { text } = await h.say(`.unpermaban ${h.victim.id}`);
    expect(text).toContain('Permaban Lifted');
    expect(h.guild.bannedIds.has(h.victim.id)).toBe(false);
    expect(h.logs[1]!.embed.title).toContain('Ban Lifted');
    expect(h.logs[1]!.embed.description).toContain('**Original ban reason:**');
    expect(h.logs[1]!.embed.description).toContain('spam');

    h.guild.bannedIds.add(h.victim.id);
    expect((await h.say(`.unpermaban <@${h.victim.id}> appeal accepted`, h.colleague)).text).toContain('Permaban Lifted');
    expect(h.guild.bans.remove).toHaveBeenLastCalledWith(h.victim.id, expect.stringContaining('appeal accepted'));
    expect((await h.say(`.unpermaban ${nextSnowflake()}`, h.guild.members.cache.get(h.guild.ownerId)!)).text).toContain('is not banned');
  });

  it('explains the usage when the id is missing or invalid', async () => {
    const h = await prefixHarness();
    expect((await h.say('.permaban')).text).toContain('Usage');
    expect((await h.say('.permaban someone spam')).text).toContain('Usage');
    expect(h.guild.bans.create).not.toHaveBeenCalled();
  });

  it('rejects ids that are not Discord users before Guard counts them', async () => {
    const h = await prefixHarness({ mode: 'ACTIVE' });
    const ghost = nextSnowflake();
    h.guild.unknownUserIds.add(ghost);
    expect((await h.say(`.permaban ${ghost}`)).text).toContain('No Discord user was found');
    expect(h.guild.bans.create).not.toHaveBeenCalled();
    expect(h.repos.guard.events).toHaveLength(0);
  });

  it('warns users who are not on the permaban list, even with Ban Members, without spamming', async () => {
    const h = await prefixHarness();
    const unlisted = h.guild.addMember({ name: 'Unlisted', roles: [h.modRole] });
    const first = await h.say(`.PERMABAN ${h.victim.id} spam`, unlisted);
    expect(first.text).toContain('You have not been granted this permission.');
    expect((await h.say(`.unpermaban ${h.victim.id}`, unlisted)).reply).not.toHaveBeenCalled(); // warned once per 10 s
    expect(h.guild.bans.create).not.toHaveBeenCalled();
    expect(h.audit).toEqual([expect.objectContaining({ command: '.permaban', success: false })]);
  });

  it('still requires Ban Members from listed users', async () => {
    const h = await prefixHarness();
    const listed = h.guild.addMember({ name: 'Listed' });
    h.env.PERMABAN_ALLOWED_USER_IDS.push(listed.id);
    expect((await h.say(`.permaban ${h.victim.id}`, listed)).text).toContain('Ban Members');
    expect(h.guild.bans.create).not.toHaveBeenCalled();
  });

  it('ignores unrelated prefixed messages silently', async () => {
    const h = await prefixHarness();
    const regular = h.guild.addMember({ name: 'Regular' });
    expect((await h.say('.hello how are you', regular)).reply).not.toHaveBeenCalled();
    expect((await h.say('...')).reply).not.toHaveBeenCalled();
    expect(h.audit).toHaveLength(0);
  });

  it('reads the permaban list from the environment (empty by default, legacy name still accepted)', () => {
    const base = { DISCORD_TOKEN: 'x'.repeat(60), DISCORD_CLIENT_ID: '100000000000000001', DATABASE_URL: 'file:./test.db' };
    expect(loadEnv(base).PERMABAN_ALLOWED_USER_IDS).toEqual([]);
    expect(loadEnv({ ...base, PERMABAN_ALLOWED_USER_IDS: ' 100000000000000002 , 100000000000000003,' }).PERMABAN_ALLOWED_USER_IDS).toEqual([
      '100000000000000002',
      '100000000000000003',
    ]);
    expect(loadEnv({ ...base, YARGI_ALLOWED_USER_IDS: '100000000000000004' }).PERMABAN_ALLOWED_USER_IDS).toEqual(['100000000000000004']);
    expect(loadEnv({ ...base, PERMABAN_ALLOWED_USER_IDS: '' }).PERMABAN_ALLOWED_USER_IDS).toEqual([]);
    expect(() => loadEnv({ ...base, PERMABAN_ALLOWED_USER_IDS: 'not-an-id' })).toThrow();
    expect(loadEnv(base).ENABLE_PREFIX_COMMANDS).toBe(true);
  });

  it('is rate limited per moderator and still counted by Guard', async () => {
    const h = await prefixHarness({ mode: 'ALERT' });
    const [a, b] = [h.guild.addMember({ name: 'A' }), h.guild.addMember({ name: 'B' })];
    await h.say(`.permaban ${a.id}`);
    expect((await h.say(`.permaban ${b.id}`)).text).toContain('You are going too fast');
    expect(h.guild.bans.create).toHaveBeenCalledTimes(1);
    const event = h.repos.guard.events.find((e) => e.executorId === h.moderator.id)!;
    expect(event.module).toBe('MEMBER_BAN');
    expect(event.details).toContain('.permaban');
  });

  it('requests the Message Content intent and the message event only when enabled', () => {
    const off = { ENABLE_GUILD_MEMBERS_INTENT: false, ENABLE_MESSAGE_LOGS: false, ENABLE_PREFIX_COMMANDS: false };
    expect(gatewayIntents(off)).not.toContain(GatewayIntentBits.MessageContent);
    expect(gatewayIntents({ ...off, ENABLE_PREFIX_COMMANDS: true })).toEqual(expect.arrayContaining([GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent]));
    const names = (prefix: boolean) => buildEventList(false, false, prefix).map((event) => event.name);
    expect(names(true)).toContain('messageCreate');
    expect(names(false)).not.toContain('messageCreate');
  });
});

describe('permanent ban list', () => {
  /** What Discord does when someone lifts a ban: the ban disappears and guildBanRemove fires. */
  const liftBan = async (h: Awaited<ReturnType<typeof prefixHarness>>, userId: string, by: string | null = null) => {
    h.guild.bannedIds.delete(userId);
    if (by) h.guild.audit({ action: AuditLogEvent.MemberBanRemove, executorId: by, targetId: userId });
    return h.yargi.enforce(asDiscord<Guild>(h.guild), userId, 'UNBAN');
  };

  it('.permaban puts the user on the list and .permabans shows it', async () => {
    const h = await prefixHarness();
    const { text } = await h.say(`.permaban ${h.victim.id} spam`);
    expect(text).toContain('Added to the permaban list');
    expect(h.repos.yargi.rows).toEqual([expect.objectContaining({ userId: h.victim.id, moderatorId: h.moderator.id, reason: 'spam' })]);
    const list = await h.say('.permabans', h.colleague);
    expect(list.text).toContain('Permaban List (1)');
    expect(list.text).toContain(h.victim.id);
    expect(list.text).toContain('spam');
    expect(h.audit.at(-1)).toMatchObject({ command: '.permabans', success: true });
  });

  it('re-bans a permabanned user immediately when someone lifts the ban, and logs who did it', async () => {
    const h = await prefixHarness();
    await h.say(`.permaban ${h.victim.id} spam`);
    const admin = h.guild.addMember({ name: 'Admin' });
    h.guild.botRole.permissions.bitfield |= PermissionFlagsBits.ViewAuditLog;

    expect(await liftBan(h, h.victim.id, admin.id)).toBe(true);
    expect(h.guild.bannedIds.has(h.victim.id)).toBe(true);
    expect(h.guild.bans.create).toHaveBeenLastCalledWith(h.victim.id, { reason: expect.stringContaining('Permaban') });
    const log = h.logs.at(-1)!.embed;
    expect(log.title).toContain('Banned Again');
    expect(log.description).toContain(`lifted by: <@${admin.id}>`);
    expect(log.description).toContain('**Re-bans:** 1');

    await liftBan(h, h.victim.id);
    expect(h.repos.yargi.rows[0]!.rebanCount).toBe(2);
  });

  it('bans a permabanned user who gets back into the server', async () => {
    const h = await prefixHarness();
    const outsider = nextSnowflake();
    await h.say(`.permaban ${outsider}`);
    h.guild.bannedIds.delete(outsider); // lifted while Ocean was offline
    expect(await h.yargi.enforce(asDiscord<Guild>(h.guild), outsider, 'JOIN')).toBe(true);
    expect(h.guild.bannedIds.has(outsider)).toBe(true);
    expect(h.logs.at(-1)!.embed.description).toContain('Rejoined the server');
  });

  it('leaves users that were never permabanned alone', async () => {
    const h = await prefixHarness();
    expect(await h.yargi.enforce(asDiscord<Guild>(h.guild), h.victim.id, 'JOIN')).toBe(false);
    expect(h.guild.bans.create).not.toHaveBeenCalled();
  });

  it('.unpermaban takes the user off the list so lifting the ban sticks', async () => {
    const h = await prefixHarness();
    await h.say(`.permaban ${h.victim.id} spam`);
    expect((await h.say(`.unpermaban ${h.victim.id}`, h.colleague)).text).toContain('Permaban Lifted');
    expect(h.repos.yargi.rows).toHaveLength(0);
    expect(h.guild.bannedIds.has(h.victim.id)).toBe(false);
    expect(await h.yargi.enforce(asDiscord<Guild>(h.guild), h.victim.id, 'JOIN')).toBe(false);
  });

  it('.unpermaban clears a permabanned user whose ban is already gone', async () => {
    const h = await prefixHarness();
    await h.say(`.permaban ${h.victim.id}`);
    h.guild.bannedIds.delete(h.victim.id);
    const { text } = await h.say(`.unpermaban ${h.victim.id}`, h.colleague);
    expect(text).toContain('was removed from the permaban list');
    expect(h.repos.yargi.rows).toHaveLength(0);
  });

  it('keeps the user on the list when the ban cannot be lifted', async () => {
    const h = await prefixHarness();
    await h.say(`.permaban ${h.victim.id}`);
    h.guild.bans.remove.mockRejectedValueOnce(new Error('Discord unavailable'));
    expect((await h.say(`.unpermaban ${h.victim.id}`, h.colleague)).text).toContain('Action failed');
    expect(h.repos.yargi.rows).toHaveLength(1);
  });

  it('reports when Ocean lacks Ban Members instead of failing silently', async () => {
    const h = await prefixHarness();
    await h.say(`.permaban ${h.victim.id}`);
    h.guild.botRole.permissions.bitfield &= ~PermissionFlagsBits.BanMembers;
    expect(await liftBan(h, h.victim.id)).toBe(false);
    expect(h.logs.at(-1)!.embed.title).toContain('Could Not Be Banned');
  });

  it('/unban refuses permabanned users and points to .unpermaban', async () => {
    const h = await modHarness();
    const yargi = new YargiService(h.repos.yargi, createSilentLogger());
    await yargi.record({ guildId: h.guild.id, userId: h.victim.id, userTag: null, moderatorId: h.moderator.id, reason: null });
    h.guild.bannedIds.add(h.victim.id);
    const reply = vi.fn(async (_payload: unknown) => undefined);
    const interaction = {
      id: nextSnowflake(),
      guild: h.guild,
      guildId: h.guild.id,
      member: h.moderator,
      deferred: false,
      replied: false,
      reply,
      deferReply: vi.fn(),
      editReply: vi.fn(),
      options: { getString: (name: string) => (name === 'user' ? h.victim.id : null) },
    };
    await unbanCommand.execute(asDiscord<ChatInputCommandInteraction<'cached'>>(interaction), asDiscord<App>({ moderation: h.moderation, yargi }));
    expect(JSON.stringify(reply.mock.calls)).toContain('.unpermaban');
    expect(h.guild.bans.remove).not.toHaveBeenCalled();
  });
});
