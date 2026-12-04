import { OverwriteType, PermissionFlagsBits } from 'discord.js';
import { describe, expect, it } from 'vitest';
import type { FakeTextChannel } from './fakes/discord';
import { createOceanHarness, withStaffRoles } from './fakes/oceanHarness';

async function ticketHarness() {
  const h = createOceanHarness();
  const staff = await withStaffRoles(h);
  const support = h.guild.addCategory('╭──・🎫 Support');
  await h.resources.set(h.guild.id, 'category:support', 'CATEGORY', support.id);
  const panelChannel = h.guild.addTextChannel('🎫・tickets', support.id);
  await h.resources.set(h.guild.id, 'channel:tickets', 'TEXT', panelChannel.id);
  const review = h.guild.addTextChannel('demo-review');
  await h.resources.set(h.guild.id, 'channel:demo-review', 'TEXT', review.id);
  const logs = h.guild.addTextChannel('ticket-logs');
  await h.logChannels.adopt(h.guild.id, { TICKET: logs.id });
  await h.settings.set(h.guild.id, 'tickets.cooldownSec', 0);
  const artist = h.guild.addMember({ name: 'Artist' });
  const collaborator = h.guild.addMember({ name: 'Collaborator' });
  const stranger = h.guild.addMember({ name: 'Stranger' });
  const open = async (who = artist) => {
    const result = await h.tickets.create(h.member(who));
    if (!result.ok || !result.channelId) throw new Error(result.message);
    const ticket = (await h.tickets.byChannel(result.channelId))!;
    return { result, ticket, channel: h.text(result.channelId) };
  };
  return { ...h, ...staff, support, panelChannel, review, logs, artist, collaborator, stranger, open };
}

const overwrite = (channel: FakeTextChannel, id: string) => channel.permissionOverwrites.cache.get(id);
const allows = (channel: FakeTextChannel, id: string, flag: bigint) => ((overwrite(channel, id)?.allow.bitfield ?? 0n) & flag) === flag;
const denies = (channel: FakeTextChannel, id: string, flag: bigint) => ((overwrite(channel, id)?.deny.bitfield ?? 0n) & flag) === flag;

describe('ticket panel', () => {
  it('publishes once and edits the same message afterwards', async () => {
    const h = await ticketHarness();
    await h.tickets.publishPanel(h.g);
    await h.settings.set(h.guild.id, 'tickets.panel.title', 'Submit a Demo');
    await h.tickets.publishPanel(h.g);
    expect(h.panelChannel.sent).toHaveLength(1);
    const payload = JSON.stringify(h.panelChannel.sent[0]!.payload);
    expect(payload).toContain('Submit a Demo');
    expect(payload).toContain('ocean:ticket:create');
  });
});

describe('ticket creation', () => {
  it('creates a private, numbered channel with strict overwrites', async () => {
    const h = await ticketHarness();
    const { channel, ticket } = await h.open();
    expect(channel.name).toBe('ticket-0001');
    expect(channel.parentId).toBe(h.support.id);
    expect(ticket.number).toBe(1);
    expect(denies(channel, h.guild.id, PermissionFlagsBits.ViewChannel)).toBe(true);
    expect(allows(channel, h.artist.id, PermissionFlagsBits.SendMessages | PermissionFlagsBits.AttachFiles | PermissionFlagsBits.EmbedLinks)).toBe(true);
    expect(denies(channel, h.artist.id, PermissionFlagsBits.ManageChannels | PermissionFlagsBits.ManageRoles | PermissionFlagsBits.ManageWebhooks)).toBe(true);
    expect(allows(channel, h.ar.id, PermissionFlagsBits.ViewChannel)).toBe(true);
    expect(allows(channel, h.management.id, PermissionFlagsBits.ViewChannel)).toBe(true);
    expect(overwrite(channel, h.stranger.id)).toBeUndefined();
    // Welcome message mentions the owner and carries the Close button.
    const welcome = JSON.stringify(channel.sent[0]!.payload);
    expect(welcome).toContain(`<@${h.artist.id}> Welcome`);
    expect(welcome).toContain('Demo Submission');
    expect(welcome).toContain(`ocean:ticket:close:${ticket.id}`);
    // A&R summary in #demo-review.
    expect(JSON.stringify(h.review.sent[0]!.payload)).toContain('New Demo Submission');
  });

  it('enforces the active ticket limit', async () => {
    const h = await ticketHarness();
    const first = await h.open();
    const second = await h.tickets.create(h.member(h.artist));
    expect(second.ok).toBe(false);
    expect(second.message).toContain(`<#${first.channel.id}>`);
  });

  it('never creates duplicates or duplicate numbers under concurrent clicks', async () => {
    const h = await ticketHarness();
    const results = await Promise.all(Array.from({ length: 5 }, () => h.tickets.create(h.member(h.artist))));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    const others = Array.from({ length: 6 }, (_, i) => h.guild.addMember({ name: `Artist${i}` }));
    const many = await Promise.all(others.map((m) => h.tickets.create(h.member(m))));
    const numbers = h.repos.tickets.tickets.map((t) => t.number);
    expect(many.every((r) => r.ok)).toBe(true);
    expect(new Set(numbers).size).toBe(numbers.length);
    expect(Math.max(...numbers)).toBe(7);
  });

  it('applies the configured cooldown', async () => {
    const h = await ticketHarness();
    await h.settings.set(h.guild.id, 'tickets.cooldownSec', 600);
    const { ticket } = await h.open();
    await h.tickets.close(h.member(h.artist), ticket, null);
    const again = await h.tickets.create(h.member(h.artist));
    expect(again.ok).toBe(false);
    expect(again.message).toMatch(/Please wait/);
  });

  it('keeps numbering after a restart', async () => {
    const h = await ticketHarness();
    await h.open();
    const restarted = createOceanHarness({ guild: h.guild, repos: h.repos });
    const result = await restarted.tickets.create(restarted.member(h.collaborator));
    expect(restarted.text(result.channelId!).name).toBe('ticket-0002');
  });

  it('refuses when the module is disabled', async () => {
    const h = await ticketHarness();
    await h.settings.setModule(h.guild.id, 'tickets', false);
    expect((await h.tickets.create(h.member(h.artist))).ok).toBe(false);
  });
});

describe('ticket members and permissions', () => {
  it('lets the owner add and remove collaborators, but not collaborators', async () => {
    const h = await ticketHarness();
    const { ticket, channel } = await h.open();
    const added = await h.tickets.addMember(h.member(h.artist), ticket, h.member(h.collaborator));
    expect(added.ok).toBe(true);
    expect(added.message).toBe(`<@${h.collaborator.id}> added to ticket <#${channel.id}>`);
    expect(allows(channel, h.collaborator.id, PermissionFlagsBits.SendMessages)).toBe(true);

    // Collaborators cannot add others, close, or change status.
    expect((await h.tickets.addMember(h.member(h.collaborator), ticket, h.member(h.stranger))).ok).toBe(false);
    expect(await h.tickets.canClose(h.member(h.collaborator), ticket)).toBe(false);
    expect((await h.tickets.setStatus(h.member(h.collaborator), ticket, 'ACCEPTED')).ok).toBe(false);
    expect((await h.tickets.claim(h.member(h.collaborator), ticket)).ok).toBe(false);

    const removed = await h.tickets.removeMember(h.member(h.artist), ticket, h.collaborator.id);
    expect(removed.message).toBe(`<@${h.collaborator.id}> removed from ticket <#${channel.id}>`);
    expect(overwrite(channel, h.collaborator.id)).toBeUndefined();
  });

  it('respects the owner-can-add setting and blocks strangers', async () => {
    const h = await ticketHarness();
    const { ticket } = await h.open();
    await h.settings.set(h.guild.id, 'tickets.ownerCanAddMembers', false);
    expect((await h.tickets.addMember(h.member(h.artist), ticket, h.member(h.collaborator))).ok).toBe(false);
    expect((await h.tickets.addMember(h.member(h.stranger), ticket, h.member(h.collaborator))).ok).toBe(false);
    expect((await h.tickets.addMember(h.member(h.reviewer), ticket, h.member(h.collaborator))).ok).toBe(true);
  });

  it('only gives Support access when enabled', async () => {
    const h = await ticketHarness();
    await h.settings.set(h.guild.id, 'tickets.supportAccess', false);
    const { channel } = await h.open();
    expect(overwrite(channel, h.support.id)).toBeUndefined();
    expect(await h.tickets.canManage(h.member(h.helper))).toBe(false);
  });
});

describe('demo review', () => {
  it('claims, transfers and records decisions without leaking notes', async () => {
    const h = await ticketHarness();
    const { ticket, channel } = await h.open();
    expect((await h.tickets.claim(h.member(h.reviewer), ticket)).ok).toBe(true);
    let fresh = (await h.tickets.byId(ticket.id))!;
    expect(fresh.claimedById).toBe(h.reviewer.id);
    expect(fresh.status).toBe('UNDER_REVIEW');
    expect(JSON.stringify(h.review.sent[0]!.payload)).toContain(`<@${h.reviewer.id}>`);

    await h.tickets.addNote(h.member(h.reviewer), fresh, 'Strong hook, mix needs work — internal only');
    const accepted = await h.tickets.setStatus(h.member(h.reviewer), fresh, 'ACCEPTED', 'Welcome aboard!');
    expect(accepted.ok).toBe(true);
    const artistVisible = channel.sent.map((m) => JSON.stringify(m.payload)).join('\n');
    expect(artistVisible).toContain('Demo Accepted');
    expect(artistVisible).toContain('not a recording, licensing, royalty or distribution agreement');
    expect(artistVisible).not.toContain('internal only');
    expect(h.repos.tickets.notes).toHaveLength(1);

    fresh = (await h.tickets.byId(ticket.id))!;
    const transferred = await h.tickets.transfer(h.member(h.reviewer), fresh, h.member(h.helper));
    expect(transferred.ok).toBe(true);
    const rejected = await h.tickets.transfer(h.member(h.reviewer), (await h.tickets.byId(ticket.id))!, h.member(h.stranger));
    expect(rejected.ok).toBe(false);
  });
});

describe('closing, transcripts and reopening', () => {
  it('locks, archives with a transcript, logs and allows reopening', async () => {
    const h = await ticketHarness();
    const { ticket, channel } = await h.open();
    channel.post(h.artist, 'Here is my demo https://soundcloud.com/artist/track <script>alert(1)</script>');
    const closed = await h.tickets.close(h.member(h.reviewer), ticket, 'Reviewed');
    expect(closed.ok).toBe(true);

    const stored = (await h.tickets.byId(ticket.id))!;
    expect(stored.closedAt).not.toBeNull();
    expect(stored.archivedAt).not.toBeNull();
    // Archived: only staff can see it.
    expect(denies(channel, h.artist.id, PermissionFlagsBits.ViewChannel)).toBe(true);
    const archive = h.guild.channels.cache.find((c) => c.name === 'Ticket Archive')!;
    expect(channel.parentId).toBe(archive.id);
    expect(archive.permissionOverwrites.cache.get(h.guild.id)!.deny.bitfield & PermissionFlagsBits.ViewChannel).toBe(PermissionFlagsBits.ViewChannel);

    const transcript = h.repos.tickets.transcripts[0]!;
    expect(transcript.filename).toBe('ocean-ticket-0001.html');
    expect(transcript.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(transcript.html).not.toContain('<script>alert');
    const log = h.logs.send.mock.calls.at(-1)?.[0] as { files: unknown[]; embeds: Array<{ toJSON(): unknown }> };
    expect(log.files).toHaveLength(1);
    expect(JSON.stringify(log.embeds[0]!.toJSON())).toContain('Reviewed');

    // A second close is refused (compare-and-set).
    expect((await h.tickets.close(h.member(h.reviewer), stored, null)).ok).toBe(false);

    const reopened = await h.tickets.reopen(h.member(h.reviewer), stored);
    expect(reopened.ok).toBe(true);
    expect(allows(channel, h.artist.id, PermissionFlagsBits.SendMessages)).toBe(true);
    expect(channel.parentId).toBe(h.support.id);
  });

  it('lets the owner close but not reopen', async () => {
    const h = await ticketHarness();
    const { ticket } = await h.open();
    expect((await h.tickets.close(h.member(h.artist), ticket, null)).ok).toBe(true);
    expect((await h.tickets.reopen(h.member(h.artist), (await h.tickets.byId(ticket.id))!)).ok).toBe(false);
  });

  it('deletes the channel only after the transcript is saved in delete mode', async () => {
    const h = await ticketHarness();
    await h.settings.set(h.guild.id, 'tickets.archiveMode', 'delete');
    const { ticket } = await h.open();
    await h.tickets.close(h.member(h.reviewer), ticket, null);
    expect(h.repos.tickets.transcripts).toHaveLength(1);
    expect((await h.tickets.byId(ticket.id))!.deletedAt).not.toBeNull();
  });
});

describe('ticket recovery', () => {
  it('closes tickets whose channel disappeared while offline', async () => {
    const h = await ticketHarness();
    const { ticket, channel } = await h.open();
    h.guild.channels.cache.delete(channel.id);
    const restarted = createOceanHarness({ guild: h.guild, repos: h.repos });
    const result = await restarted.tickets.reconcile(h.g);
    expect(result.repaired).toBe(1);
    const stored = (await restarted.tickets.byId(ticket.id))!;
    expect(stored.closedAt).not.toBeNull();
    expect(stored.deletedAt).not.toBeNull();
    // The owner can open a new ticket again.
    expect((await restarted.tickets.create(restarted.member(h.artist))).ok).toBe(true);
  });

  it('records demo links from participants only, without fetching them', async () => {
    const h = await ticketHarness();
    const { ticket, channel } = await h.open();
    await h.tickets.reconcile(h.g);
    const message = channel.post(h.artist, 'Demo: https://drive.google.com/file/d/abc and http://insecure.example.com');
    await h.tickets.trackMessage(Object.assign(message, { channelId: channel.id, guild: h.g, inGuild: () => true }) as never);
    const stranger = channel.post(h.stranger, 'https://evil.example.com/x');
    await h.tickets.trackMessage(Object.assign(stranger, { channelId: channel.id, guild: h.g }) as never);
    const stored = (await h.tickets.byId(ticket.id))!;
    expect(stored.demoLinks).toBe('https://drive.google.com/file/d/abc');
  });

  it('keeps guilds isolated', async () => {
    const a = await ticketHarness();
    const b = createOceanHarness({ repos: a.repos });
    await a.open();
    expect(await b.tickets.listOpen(b.guild.id)).toHaveLength(0);
    expect(await b.repos.tickets.findByNumber(b.guild.id, 1)).toBeNull();
    void OverwriteType;
  });
});
