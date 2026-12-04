import { ChannelType, PermissionFlagsBits } from 'discord.js';
import { describe, expect, it } from 'vitest';
import { LAYOUT, LAYOUT_ROLES } from '../src/modules/setup/layout';
import { normalizeName } from '../src/modules/setup/SetupService';
import { FakeGuild, type AnyFakeChannel } from './fakes/discord';
import { createOceanHarness } from './fakes/oceanHarness';

const SETUP_PERMISSIONS =
  PermissionFlagsBits.ManageChannels |
  PermissionFlagsBits.ManageRoles |
  PermissionFlagsBits.ViewChannel |
  PermissionFlagsBits.SendMessages |
  PermissionFlagsBits.EmbedLinks |
  PermissionFlagsBits.AttachFiles |
  PermissionFlagsBits.ReadMessageHistory |
  PermissionFlagsBits.ManageMessages |
  PermissionFlagsBits.Connect |
  PermissionFlagsBits.MoveMembers |
  PermissionFlagsBits.ViewAuditLog;

function setupHarness(guild = new FakeGuild({ botPermissions: SETUP_PERMISSIONS })) {
  const h = createOceanHarness({ guild });
  const run = (mode: 'setup' | 'repair' | 'preview' = 'setup') => h.setup.run(h.g, h.guild.ownerId, mode);
  const named = (name: string) => [...h.guild.channels.cache.values()].filter((c) => c.name === name);
  return { ...h, run, named };
}

const expectedChannelCount = () => LAYOUT.reduce((sum, category) => sum + (category.key ? 1 : 0) + category.channels.length, 0);

describe('automatic setup on a clean server', () => {
  it('creates every role, category and channel of the layout', async () => {
    const h = setupHarness();
    const report = await h.run();
    expect(report.failed).toEqual([]);
    for (const role of LAYOUT_ROLES) expect(h.guild.roles.cache.some((r) => r.name === role.name)).toBe(true);
    expect(h.guild.channels.cache.size).toBe(expectedChannelCount());
    expect(h.named('📕・rules')[0]!.parentId).toBeNull();
    expect(h.named('🔊・Channel')).toHaveLength(4);
    expect(h.named('🔊・Channel').map((c) => (c as { userLimit: number }).userLimit).sort((a, b) => a - b)).toEqual([2, 3, 10, 99]);
    const stats = h.guild.channels.cache.filter((c) => c.name.startsWith('all-members-'));
    expect(stats.size).toBe(1);
    // Ticket panel and rules were published.
    const tickets = h.named('🎫・tickets')[0] as unknown as { sent: unknown[] };
    expect(tickets.sent).toHaveLength(1);
    const rules = h.named('📕・rules')[0] as unknown as { sent: unknown[] };
    expect(rules.sent).toHaveLength(1);
    // Log channels are adopted by the log system.
    expect(await h.logChannels.getChannelId(h.guild.id, 'TICKET')).toBe(h.named('ticket-logs')[0]!.id);
    expect(await h.logChannels.getChannelId(h.guild.id, 'GUARD')).toBe(h.named('moderation-logs')[0]!.id);
  });

  it('never grants the Administrator permission and keeps staff channels private', async () => {
    const h = setupHarness();
    await h.run();
    for (const role of h.guild.roles.cache.values()) {
      if (role.id === h.guild.botRole.id) continue;
      expect(role.permissions.bitfield & PermissionFlagsBits.Administrator).toBe(0n);
    }
    const everyoneDenied = (c: AnyFakeChannel) => ((c.permissionOverwrites.cache.get(h.guild.id)?.deny.bitfield ?? 0n) & PermissionFlagsBits.ViewChannel) !== 0n;
    for (const name of ['staff-chat', 'demo-review', 'ticket-logs', 'moderation-logs', 'server-logs', 'bot-logs', '🔊 Staff Voice', 'Staff']) {
      expect(everyoneDenied(h.named(name)[0]!), name).toBe(true);
    }
    const arId = (await h.resources.id(h.guild.id, 'role:ar'))!;
    const modId = (await h.resources.id(h.guild.id, 'role:moderator'))!;
    const review = h.named('demo-review')[0]!;
    expect(review.permissionOverwrites.cache.has(arId)).toBe(true);
    expect(review.permissionOverwrites.cache.has(modId)).toBe(false);
    // Read-only community channels.
    const announcements = h.named('📣・announcements')[0]!;
    expect((announcements.permissionOverwrites.cache.get(h.guild.id)!.deny.bitfield & PermissionFlagsBits.SendMessages) !== 0n).toBe(true);
  });

  it('creates roles so the most privileged one is highest', async () => {
    const h = setupHarness();
    await h.run();
    const position = (name: string) => h.guild.roles.cache.find((r) => r.name === name)!.position;
    expect(position('Administrator')).toBeGreaterThan(position('Management'));
    expect(position('Management')).toBeGreaterThan(position('A&R'));
    expect(position('Member')).toBeGreaterThan(position('Bots'));
  });
});

describe('repeated and repaired setup', () => {
  it('is idempotent: running it again creates nothing', async () => {
    const h = setupHarness();
    await h.run();
    const channels = h.guild.channels.create.mock.calls.length;
    const roles = h.guild.roles.create.mock.calls.length;
    const second = await h.run();
    expect(h.guild.channels.create.mock.calls.length).toBe(channels);
    expect(h.guild.roles.create.mock.calls.length).toBe(roles);
    expect(second.created).toEqual([]);
    // Panels were edited, not reposted.
    expect((h.named('🎫・tickets')[0] as unknown as { sent: unknown[] }).sent).toHaveLength(1);
    expect((h.named('📕・rules')[0] as unknown as { sent: unknown[] }).sent).toHaveLength(1);
  });

  it('survives renames because resources are tracked by ID', async () => {
    const h = setupHarness();
    await h.run();
    h.named('💬・general')[0]!.name = 'lobby';
    const before = h.guild.channels.cache.size;
    await h.run();
    expect(h.guild.channels.cache.size).toBe(before);
    expect(h.named('💬・general')).toHaveLength(0);
  });

  it('recreates a deleted role and channel on repair', async () => {
    const h = setupHarness();
    await h.run();
    const arId = (await h.resources.id(h.guild.id, 'role:ar'))!;
    h.guild.roles.cache.delete(arId);
    const review = h.named('demo-review')[0]!;
    h.guild.channels.cache.delete(review.id);
    const report = await h.run('repair');
    expect(report.created).toEqual(expect.arrayContaining(['@A&R', '#demo-review']));
    expect(h.named('demo-review')).toHaveLength(1);
    expect(await h.resources.id(h.guild.id, 'role:ar')).not.toBe(arId);
  });

  it('reports missing resources in status', async () => {
    const h = setupHarness();
    await h.run();
    h.guild.channels.cache.delete(h.named('🎧・playlists')[0]!.id);
    const status = await h.setup.status(h.g);
    expect(status.missing).toContain('🎧・playlists');
  });
});

describe('setup on an existing server', () => {
  it('reuses equivalent channels and roles and never touches unrelated ones', async () => {
    const guild = new FakeGuild({ botPermissions: SETUP_PERMISSIONS });
    const existingGeneral = guild.addTextChannel('general');
    const unrelated = guild.addTextChannel('memes');
    const mod = guild.addRole({ name: 'Mods', position: 5 });
    const h = setupHarness(guild);
    const report = await h.run();
    expect(report.failed).toEqual([]);
    expect(await h.resources.id(h.guild.id, 'channel:general')).toBe(existingGeneral.id);
    expect(await h.resources.id(h.guild.id, 'role:moderator')).toBe(mod.id);
    expect(h.guild.channels.cache.get(unrelated.id)?.name).toBe('memes');
    expect(unrelated.delete).not.toHaveBeenCalled();
    expect(h.guild.roles.cache.filter((r) => normalizeName(r.name) === 'moderator' || r.name === 'Mods').size).toBe(1);
  });

  it('does not adopt a public channel as a private staff channel', async () => {
    const guild = new FakeGuild({ botPermissions: SETUP_PERMISSIONS });
    const publicStaff = guild.addTextChannel('staff-chat');
    const h = setupHarness(guild);
    await h.run();
    expect(await h.resources.id(h.guild.id, 'channel:staff-chat')).not.toBe(publicStaff.id);
  });

  it('skips modules that were disabled in Advanced Settings', async () => {
    const h = setupHarness();
    await h.settings.setModule(h.guild.id, 'statistics', false);
    await h.settings.setModule(h.guild.id, 'giveaways', false);
    const report = await h.run();
    expect(report.progress.steps.statistics.status).toBe('skipped');
    expect(h.guild.channels.cache.some((c) => c.name.startsWith('all-members-'))).toBe(false);
    expect(h.named('🎁・giveaways')).toHaveLength(0);
  });
});

describe('setup preview and permissions', () => {
  it('previews without making any change', async () => {
    const h = setupHarness();
    const report = await h.run('preview');
    expect(h.guild.channels.create).not.toHaveBeenCalled();
    expect(h.guild.roles.create).not.toHaveBeenCalled();
    expect(report.planned.length).toBeGreaterThan(30);
  });

  it('reports missing bot permissions', () => {
    const h = setupHarness(new FakeGuild({ botPermissions: PermissionFlagsBits.ViewChannel }));
    expect(h.setup.missingPermissions(h.g)).toEqual(expect.arrayContaining(['Manage Channels', 'Manage Roles']));
  });

  it('serialises concurrent runs instead of building twice', async () => {
    const h = setupHarness();
    await Promise.all([h.run(), h.run()]);
    expect(h.guild.channels.cache.filter((c) => c.type === ChannelType.GuildCategory && c.name === 'Staff').size).toBe(1);
    expect(h.named('💬・general')).toHaveLength(1);
  });
});
