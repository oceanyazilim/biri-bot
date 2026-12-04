import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPrismaRepositories } from '../../src/database/repositories/prismaRepositories';
import type { Repositories } from '../../src/database/repositories/types';

/**
 * Runs the real Prisma repositories against an SQLite database. Prepare it with
 * `npm run test:integration` (or `node scripts/integration-db.mjs`); without it
 * these tests are skipped.
 */
const clientDir = join(__dirname, '..', '..', 'node_modules', '.ocean-integration', 'client');
const available = existsSync(join(clientDir, 'index.js'));

describe.skipIf(!available)('Prisma repositories (SQLite integration)', () => {
  let prisma: PrismaClient;
  let repos: Repositories;
  const guildA = '100000000000000001';
  const guildB = '100000000000000002';

  beforeAll(async () => {
    const module = (await import(join(clientDir, 'index.js'))) as { PrismaClient: new () => PrismaClient };
    prisma = new module.PrismaClient();
    await prisma.$connect();
    repos = createPrismaRepositories(prisma);
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  beforeEach(async () => {
    await prisma.ticketTranscript.deleteMany();
    await prisma.ticketNote.deleteMany();
    await prisma.ticketEvent.deleteMany();
    await prisma.ticketMember.deleteMany();
    await prisma.ticket.deleteMany();
    await prisma.guildCounter.deleteMany();
    await prisma.moderationCase.deleteMany();
    await prisma.guildSettings.deleteMany();
    await prisma.guildResource.deleteMany();
    await prisma.giveawayEntry.deleteMany();
    await prisma.giveaway.deleteMany();
    await prisma.boostRecord.deleteMany();
    await prisma.playlist.deleteMany();
  });

  it('allocates unique ticket numbers under concurrency and enforces the active limit', async () => {
    const owners = Array.from({ length: 8 }, (_, i) => `2000000000000000${String(i).padStart(2, '0')}`);
    const created = await Promise.all(owners.map((owner) => repos.tickets.createIfUnderLimit(guildA, owner, 1)));
    expect(created.every((result) => result.ok)).toBe(true);
    const numbers = created.map((result) => (result.ok ? result.ticket.number : 0)).sort((a, b) => a - b);
    expect(numbers).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

    const same = await Promise.all(Array.from({ length: 4 }, () => repos.tickets.createIfUnderLimit(guildA, '300000000000000000', 1)));
    expect(same.filter((result) => result.ok)).toHaveLength(1);
  });

  it('keeps ticket numbering per guild and closes only once', async () => {
    const a = await repos.tickets.createIfUnderLimit(guildA, '300000000000000001', 1);
    const b = await repos.tickets.createIfUnderLimit(guildB, '300000000000000001', 1);
    expect(a.ok && a.ticket.number).toBe(1);
    expect(b.ok && b.ticket.number).toBe(1);
    if (!a.ok) throw new Error('unreachable');
    expect(await repos.tickets.close(a.ticket.id, { closedById: 'x', closeReason: null })).not.toBeNull();
    expect(await repos.tickets.close(a.ticket.id, { closedById: 'x', closeReason: null })).toBeNull();
    expect(await repos.tickets.reopen(a.ticket.id)).not.toBeNull();
    expect(await repos.tickets.listOpen(guildB)).toHaveLength(1);
  });

  it('cascades ticket members, notes and transcripts', async () => {
    const created = await repos.tickets.createIfUnderLimit(guildA, '300000000000000002', 1);
    if (!created.ok) throw new Error('unreachable');
    const id = created.ticket.id;
    expect(await repos.tickets.addMember(id, '400000000000000000', 'a')).toBe(true);
    expect(await repos.tickets.addMember(id, '400000000000000000', 'a')).toBe(false);
    await repos.tickets.addNote(id, guildA, 'staff', 'internal');
    await repos.tickets.saveTranscript({ ticketId: id, guildId: guildA, filename: 'ocean-ticket-0001.html', html: '<html></html>', messageCount: 0, expiresAt: new Date(Date.now() - 1000) });
    expect(await repos.tickets.purgeExpiredTranscripts(new Date())).toBe(1);
    await prisma.ticket.delete({ where: { id } });
    expect(await prisma.ticketMember.count()).toBe(0);
    expect(await prisma.ticketNote.count()).toBe(0);
  });

  it('numbers moderation cases per guild', async () => {
    const first = await repos.cases.create({ guildId: guildA, action: 'WARN', targetId: '1', targetTag: null, moderatorId: '2', reason: 'spam' });
    const second = await repos.cases.create({ guildId: guildA, action: 'BAN', targetId: '1', targetTag: null, moderatorId: '2', reason: null });
    const other = await repos.cases.create({ guildId: guildB, action: 'WARN', targetId: '1', targetTag: null, moderatorId: '2', reason: null });
    expect([first.caseNumber, second.caseNumber, other.caseNumber]).toEqual([1, 2, 1]);
    expect(await repos.cases.listForTarget(guildA, '1', { action: 'WARN', activeOnly: true })).toHaveLength(1);
    expect(await repos.cases.deactivate(guildA, 1)).toBe(true);
    expect(await repos.cases.listForTarget(guildA, '1', { action: 'WARN', activeOnly: true })).toHaveLength(0);
  });

  it('persists settings, resources, giveaways, playlists and boosts', async () => {
    await repos.settings.save(guildA, '{"tickets":{"maxActivePerUser":2}}');
    expect((await repos.settings.save(guildA, '{}')).version).toBe(2);
    await repos.resources.set(guildA, 'channel:tickets', 'TEXT', '500000000000000000');
    await repos.resources.set(guildA, 'channel:tickets', 'TEXT', '500000000000000001');
    expect((await repos.resources.list(guildA)).map((r) => r.discordId)).toEqual(['500000000000000001']);
    expect(await repos.resources.list(guildB)).toEqual([]);

    const giveaway = await repos.giveaways.create({ guildId: guildA, channelId: 'c', title: 't', prize: 'p', winnerCount: 1, endsAt: new Date(), eligibleRoleIds: ['1', '2'], hostId: 'h' });
    expect(await repos.giveaways.addEntry(giveaway.id, 'u')).toBe(true);
    expect(await repos.giveaways.addEntry(giveaway.id, 'u')).toBe(false);
    expect(await repos.giveaways.finish(giveaway.id, 'ENDED', ['u'])).not.toBeNull();
    expect(await repos.giveaways.finish(giveaway.id, 'ENDED', ['u'])).toBeNull();
    expect(await repos.giveaways.finish(giveaway.id, 'ENDED', ['u'], { reroll: true })).not.toBeNull();

    expect(await repos.playlists.create({ guildId: guildA, title: 'x', url: 'https://open.spotify.com/p/1', platform: 'Spotify', description: null, addedById: 'a' })).not.toBeNull();
    expect(await repos.playlists.create({ guildId: guildA, title: 'y', url: 'https://open.spotify.com/p/1', platform: 'Spotify', description: null, addedById: 'a' })).toBeNull();

    const since = new Date('2026-12-01T00:00:00Z');
    expect(await repos.boosts.recordIfNew(guildA, 'u', since)).toBe(true);
    expect(await repos.boosts.recordIfNew(guildA, 'u', since)).toBe(false);
  });
});
