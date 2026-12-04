import { Prisma, type PrismaClient } from '@prisma/client';
import { withRetry } from '../../utils/async';
import { isUniqueViolation } from '../../utils/discordErrors';
import type {
  BoostRepository,
  CaseCreate,
  CaseRepository,
  CounterRepository,
  CreateTicketResult,
  GiveawayCreate,
  GiveawayRepository,
  OceanRepositories,
  PlaylistRepository,
  ResourceRepository,
  ResourceType,
  SettingsRepository,
  TicketRepository,
  TicketUpdate,
} from './oceanTypes';

type Db = Prisma.TransactionClient | PrismaClient;

/** Serializable transactions may abort under contention; unique collisions on counters are retried too. */
function isRetryable(error: unknown): boolean {
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  return code === 'P2034' || code === 'P2002';
}

const RETRY = { attempts: 6, baseDelayMs: 25, shouldRetry: isRetryable };

async function nextCounter(db: Db, guildId: string, name: string): Promise<number> {
  const row = await db.guildCounter.upsert({
    where: { guildId_name: { guildId, name } },
    create: { guildId, name, value: 1 },
    update: { value: { increment: 1 } },
  });
  return row.value;
}

class PrismaSettingsRepository implements SettingsRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async get(guildId: string) {
    const row = await this.prisma.guildSettings.findUnique({ where: { guildId } });
    return row ? { data: row.data, version: row.version } : null;
  }

  async save(guildId: string, data: string) {
    const row = await this.prisma.guildSettings.upsert({
      where: { guildId },
      create: { guildId, data },
      update: { data, version: { increment: 1 } },
    });
    return { data: row.data, version: row.version };
  }
}

class PrismaResourceRepository implements ResourceRepository {
  constructor(private readonly prisma: PrismaClient) {}

  list(guildId: string) {
    return this.prisma.guildResource.findMany({ where: { guildId }, orderBy: { key: 'asc' } });
  }

  get(guildId: string, key: string) {
    return this.prisma.guildResource.findUnique({ where: { guildId_key: { guildId, key } } });
  }

  set(guildId: string, key: string, type: ResourceType, discordId: string, channelId: string | null = null) {
    return this.prisma.guildResource.upsert({
      where: { guildId_key: { guildId, key } },
      create: { guildId, key, type, discordId, channelId },
      update: { type, discordId, channelId },
    });
  }

  async remove(guildId: string, key: string) {
    const { count } = await this.prisma.guildResource.deleteMany({ where: { guildId, key } });
    return count > 0;
  }
}

class PrismaCounterRepository implements CounterRepository {
  constructor(private readonly prisma: PrismaClient) {}

  next(guildId: string, name: string) {
    return withRetry(() => nextCounter(this.prisma, guildId, name), RETRY);
  }

  async peek(guildId: string, name: string) {
    const row = await this.prisma.guildCounter.findUnique({ where: { guildId_name: { guildId, name } } });
    return row?.value ?? 0;
  }
}

class PrismaTicketRepository implements TicketRepository {
  constructor(private readonly prisma: PrismaClient) {}

  createIfUnderLimit(guildId: string, ownerId: string, maxActive: number): Promise<CreateTicketResult> {
    return withRetry(
      () =>
        this.prisma.$transaction(
          async (tx): Promise<CreateTicketResult> => {
            const open = await tx.ticket.findMany({ where: { guildId, ownerId, closedAt: null, deletedAt: null } });
            if (open.length >= maxActive) return { ok: false, reason: 'LIMIT', open };
            const number = await nextCounter(tx, guildId, 'ticket');
            const ticket = await tx.ticket.create({ data: { guildId, ownerId, number } });
            return { ok: true, ticket };
          },
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
        ),
      RETRY,
    );
  }

  findById(id: string) {
    return this.prisma.ticket.findUnique({ where: { id } });
  }

  findByChannel(channelId: string) {
    return this.prisma.ticket.findUnique({ where: { channelId } });
  }

  findByNumber(guildId: string, number: number) {
    return this.prisma.ticket.findUnique({ where: { guildId_number: { guildId, number } } });
  }

  listOpen(guildId: string) {
    return this.prisma.ticket.findMany({ where: { guildId, closedAt: null, deletedAt: null }, orderBy: { number: 'asc' } });
  }

  listOpenByOwner(guildId: string, ownerId: string) {
    return this.prisma.ticket.findMany({ where: { guildId, ownerId, closedAt: null, deletedAt: null }, orderBy: { number: 'asc' } });
  }

  listWithChannels(guildId: string) {
    return this.prisma.ticket.findMany({ where: { guildId, deletedAt: null, NOT: { channelId: null } } });
  }

  lastCreatedByOwner(guildId: string, ownerId: string) {
    return this.prisma.ticket.findFirst({ where: { guildId, ownerId }, orderBy: { openedAt: 'desc' } });
  }

  async update(id: string, data: TicketUpdate) {
    try {
      return await this.prisma.ticket.update({ where: { id }, data });
    } catch (error) {
      if ((error as { code?: unknown }).code === 'P2025') return null;
      throw error;
    }
  }

  async close(id: string, data: { closedById: string; closeReason: string | null }) {
    const { count } = await this.prisma.ticket.updateMany({ where: { id, closedAt: null }, data: { ...data, closedAt: new Date() } });
    return count === 1 ? this.findById(id) : null;
  }

  async reopen(id: string) {
    const { count } = await this.prisma.ticket.updateMany({
      where: { id, NOT: { closedAt: null }, deletedAt: null },
      data: { closedAt: null, closedById: null, closeReason: null, archivedAt: null },
    });
    return count === 1 ? this.findById(id) : null;
  }

  listMembers(ticketId: string) {
    return this.prisma.ticketMember.findMany({ where: { ticketId }, orderBy: { createdAt: 'asc' } });
  }

  async addMember(ticketId: string, userId: string, addedById: string) {
    try {
      await this.prisma.ticketMember.create({ data: { ticketId, userId, addedById } });
      return true;
    } catch (error) {
      if (isUniqueViolation(error)) return false;
      throw error;
    }
  }

  async removeMember(ticketId: string, userId: string) {
    const { count } = await this.prisma.ticketMember.deleteMany({ where: { ticketId, userId } });
    return count > 0;
  }

  async addEvent(ticketId: string, guildId: string, type: string, actorId: string | null, data: Record<string, unknown> = {}) {
    await this.prisma.ticketEvent.create({ data: { ticketId, guildId, type, actorId, data: JSON.stringify(data) } });
  }

  listEvents(ticketId: string) {
    return this.prisma.ticketEvent.findMany({ where: { ticketId }, orderBy: { createdAt: 'asc' } });
  }

  addNote(ticketId: string, guildId: string, authorId: string, content: string) {
    return this.prisma.ticketNote.create({ data: { ticketId, guildId, authorId, content } });
  }

  listNotes(ticketId: string) {
    return this.prisma.ticketNote.findMany({ where: { ticketId }, orderBy: { createdAt: 'asc' } });
  }

  saveTranscript(input: Parameters<TicketRepository['saveTranscript']>[0]) {
    return this.prisma.ticketTranscript.create({ data: input });
  }

  latestTranscript(ticketId: string) {
    return this.prisma.ticketTranscript.findFirst({ where: { ticketId }, orderBy: { createdAt: 'desc' } });
  }

  async purgeExpiredTranscripts(now: Date) {
    const { count } = await this.prisma.ticketTranscript.deleteMany({ where: { expiresAt: { lt: now } } });
    return count;
  }
}

class PrismaCaseRepository implements CaseRepository {
  constructor(private readonly prisma: PrismaClient) {}

  create(input: CaseCreate) {
    return withRetry(
      () =>
        this.prisma.$transaction(
          async (tx) => {
            const caseNumber = await nextCounter(tx, input.guildId, 'case');
            return tx.moderationCase.create({
              data: { ...input, durationSec: input.durationSec ?? null, expiresAt: input.expiresAt ?? null, caseNumber },
            });
          },
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
        ),
      RETRY,
    );
  }

  get(guildId: string, caseNumber: number) {
    return this.prisma.moderationCase.findUnique({ where: { guildId_caseNumber: { guildId, caseNumber } } });
  }

  listForTarget(guildId: string, targetId: string, options: { action?: string; activeOnly?: boolean; limit?: number } = {}) {
    return this.prisma.moderationCase.findMany({
      where: { guildId, targetId, ...(options.action ? { action: options.action } : {}), ...(options.activeOnly ? { active: true } : {}) },
      orderBy: { caseNumber: 'desc' },
      take: options.limit ?? 25,
    });
  }

  async deactivate(guildId: string, caseNumber: number) {
    const { count } = await this.prisma.moderationCase.updateMany({ where: { guildId, caseNumber, active: true }, data: { active: false } });
    return count > 0;
  }
}

class PrismaGiveawayRepository implements GiveawayRepository {
  constructor(private readonly prisma: PrismaClient) {}

  create(input: GiveawayCreate) {
    return this.prisma.giveaway.create({ data: { ...input, eligibleRoleIds: input.eligibleRoleIds.join(',') } });
  }

  get(id: string) {
    return this.prisma.giveaway.findUnique({ where: { id } });
  }

  async setMessage(id: string, messageId: string) {
    await this.prisma.giveaway.update({ where: { id }, data: { messageId } });
  }

  listActive() {
    return this.prisma.giveaway.findMany({ where: { status: 'ACTIVE' }, orderBy: { endsAt: 'asc' } });
  }

  listByGuild(guildId: string, limit: number) {
    return this.prisma.giveaway.findMany({ where: { guildId }, orderBy: { createdAt: 'desc' }, take: limit });
  }

  async addEntry(giveawayId: string, userId: string) {
    try {
      await this.prisma.giveawayEntry.create({ data: { giveawayId, userId } });
      return true;
    } catch (error) {
      if (isUniqueViolation(error)) return false;
      throw error;
    }
  }

  async removeEntry(giveawayId: string, userId: string) {
    const { count } = await this.prisma.giveawayEntry.deleteMany({ where: { giveawayId, userId } });
    return count > 0;
  }

  listEntries(giveawayId: string) {
    return this.prisma.giveawayEntry.findMany({ where: { giveawayId } });
  }

  countEntries(giveawayId: string) {
    return this.prisma.giveawayEntry.count({ where: { giveawayId } });
  }

  async finish(id: string, status: 'ENDED' | 'CANCELLED', winnerIds: string[], options: { reroll?: boolean } = {}) {
    const from = options.reroll ? 'ENDED' : 'ACTIVE';
    const { count } = await this.prisma.giveaway.updateMany({
      where: { id, status: from },
      data: { status, winnerIds: winnerIds.join(','), endedAt: new Date() },
    });
    return count === 1 ? this.get(id) : null;
  }
}

class PrismaPlaylistRepository implements PlaylistRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async create(input: Parameters<PlaylistRepository['create']>[0]) {
    try {
      return await this.prisma.playlist.create({ data: input });
    } catch (error) {
      if (isUniqueViolation(error)) return null;
      throw error;
    }
  }

  get(guildId: string, id: string) {
    return this.prisma.playlist.findFirst({ where: { guildId, id } });
  }

  list(guildId: string) {
    return this.prisma.playlist.findMany({ where: { guildId }, orderBy: { createdAt: 'asc' } });
  }

  async setMessage(id: string, channelId: string, messageId: string) {
    await this.prisma.playlist.update({ where: { id }, data: { channelId, messageId } });
  }

  async remove(guildId: string, id: string) {
    const { count } = await this.prisma.playlist.deleteMany({ where: { guildId, id } });
    return count > 0;
  }
}

class PrismaBoostRepository implements BoostRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async recordIfNew(guildId: string, userId: string, premiumSince: Date) {
    try {
      await this.prisma.boostRecord.create({ data: { guildId, userId, premiumSince } });
      return true;
    } catch (error) {
      if (isUniqueViolation(error)) return false;
      throw error;
    }
  }
}

export function createOceanRepositories(prisma: PrismaClient): OceanRepositories {
  return {
    settings: new PrismaSettingsRepository(prisma),
    resources: new PrismaResourceRepository(prisma),
    counters: new PrismaCounterRepository(prisma),
    tickets: new PrismaTicketRepository(prisma),
    cases: new PrismaCaseRepository(prisma),
    giveaways: new PrismaGiveawayRepository(prisma),
    playlists: new PrismaPlaylistRepository(prisma),
    boosts: new PrismaBoostRepository(prisma),
  };
}
