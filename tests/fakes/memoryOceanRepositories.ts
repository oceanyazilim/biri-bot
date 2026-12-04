import type {
  BoostRepository,
  CaseCreate,
  CaseRepository,
  CounterRepository,
  Giveaway,
  GiveawayCreate,
  GiveawayEntry,
  GiveawayRepository,
  GuildResource,
  ModerationCase,
  OceanRepositories,
  Playlist,
  PlaylistRepository,
  ResourceRepository,
  ResourceType,
  SettingsRepository,
  StoredSettings,
  Ticket,
  TicketEvent,
  TicketMember,
  TicketNote,
  TicketRepository,
  TicketTranscript,
  TicketUpdate,
} from '../../src/database/repositories/oceanTypes';

let sequence = 0;
const id = () => `oc${++sequence}`;
/** Yields to the event loop like a real database round trip, so concurrency bugs can surface in tests. */
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

export class MemorySettingsRepository implements SettingsRepository {
  rows = new Map<string, StoredSettings>();
  async get(guildId: string) {
    return this.rows.get(guildId) ?? null;
  }
  async save(guildId: string, data: string) {
    const row = { data, version: (this.rows.get(guildId)?.version ?? 0) + 1 };
    this.rows.set(guildId, row);
    return row;
  }
}

export class MemoryResourceRepository implements ResourceRepository {
  rows: GuildResource[] = [];
  async list(guildId: string) {
    return this.rows.filter((r) => r.guildId === guildId);
  }
  async get(guildId: string, key: string) {
    return this.rows.find((r) => r.guildId === guildId && r.key === key) ?? null;
  }
  async set(guildId: string, key: string, type: ResourceType, discordId: string, channelId: string | null = null) {
    const now = new Date();
    const existing = await this.get(guildId, key);
    if (existing) {
      Object.assign(existing, { type, discordId, channelId, updatedAt: now });
      return existing;
    }
    const row: GuildResource = { id: id(), guildId, key, type, discordId, channelId, createdAt: now, updatedAt: now };
    this.rows.push(row);
    return row;
  }
  async remove(guildId: string, key: string) {
    const before = this.rows.length;
    this.rows = this.rows.filter((r) => !(r.guildId === guildId && r.key === key));
    return this.rows.length < before;
  }
}

export class MemoryCounterRepository implements CounterRepository {
  values = new Map<string, number>();
  nextSync(guildId: string, name: string) {
    const key = `${guildId}:${name}`;
    const value = (this.values.get(key) ?? 0) + 1;
    this.values.set(key, value);
    return value;
  }
  async next(guildId: string, name: string) {
    return this.nextSync(guildId, name);
  }
  async peek(guildId: string, name: string) {
    return this.values.get(`${guildId}:${name}`) ?? 0;
  }
}

export class MemoryTicketRepository implements TicketRepository {
  tickets: Ticket[] = [];
  members: TicketMember[] = [];
  events: TicketEvent[] = [];
  notes: TicketNote[] = [];
  transcripts: TicketTranscript[] = [];
  constructor(private readonly counters: MemoryCounterRepository) {}

  async createIfUnderLimit(guildId: string, ownerId: string, maxActive: number) {
    await tick();
    // Check-and-insert happens without awaiting, mirroring the serializable transaction.
    const open = this.tickets.filter((t) => t.guildId === guildId && t.ownerId === ownerId && !t.closedAt && !t.deletedAt);
    if (open.length >= maxActive) return { ok: false as const, reason: 'LIMIT' as const, open };
    const now = new Date();
    const ticket: Ticket = {
      id: id(),
      guildId,
      number: this.counters.nextSync(guildId, 'ticket'),
      channelId: null,
      ownerId,
      status: 'NEW',
      priority: 'NORMAL',
      claimedById: null,
      artistName: null,
      trackName: null,
      demoLinks: '',
      attachmentCount: 0,
      collaborators: null,
      submissionNotes: null,
      reviewChannelId: null,
      reviewMessageId: null,
      openedAt: now,
      closedAt: null,
      closedById: null,
      closeReason: null,
      archivedAt: null,
      deletedAt: null,
      updatedAt: now,
    };
    if (this.tickets.some((t) => t.guildId === guildId && t.number === ticket.number)) throw Object.assign(new Error('unique'), { code: 'P2002' });
    this.tickets.push(ticket);
    return { ok: true as const, ticket: { ...ticket } };
  }
  private find(predicate: (t: Ticket) => boolean) {
    const found = this.tickets.find(predicate);
    return found ? { ...found } : null;
  }
  async findById(ticketId: string) {
    return this.find((t) => t.id === ticketId);
  }
  async findByChannel(channelId: string) {
    return this.find((t) => t.channelId === channelId);
  }
  async findByNumber(guildId: string, number: number) {
    return this.find((t) => t.guildId === guildId && t.number === number);
  }
  async listOpen(guildId: string) {
    return this.tickets.filter((t) => t.guildId === guildId && !t.closedAt && !t.deletedAt).map((t) => ({ ...t }));
  }
  async listOpenByOwner(guildId: string, ownerId: string) {
    return (await this.listOpen(guildId)).filter((t) => t.ownerId === ownerId);
  }
  async listWithChannels(guildId: string) {
    return this.tickets.filter((t) => t.guildId === guildId && !t.deletedAt && t.channelId).map((t) => ({ ...t }));
  }
  async lastCreatedByOwner(guildId: string, ownerId: string) {
    const owned = this.tickets.filter((t) => t.guildId === guildId && t.ownerId === ownerId);
    const last = owned[owned.length - 1];
    return last ? { ...last } : null;
  }
  async update(ticketId: string, data: TicketUpdate) {
    const ticket = this.tickets.find((t) => t.id === ticketId);
    if (!ticket) return null;
    Object.assign(ticket, data, { updatedAt: new Date() });
    return { ...ticket };
  }
  async close(ticketId: string, data: { closedById: string; closeReason: string | null }) {
    const ticket = this.tickets.find((t) => t.id === ticketId && !t.closedAt);
    if (!ticket) return null;
    Object.assign(ticket, data, { closedAt: new Date() });
    return { ...ticket };
  }
  async reopen(ticketId: string) {
    const ticket = this.tickets.find((t) => t.id === ticketId && t.closedAt && !t.deletedAt);
    if (!ticket) return null;
    Object.assign(ticket, { closedAt: null, closedById: null, closeReason: null, archivedAt: null });
    return { ...ticket };
  }
  async listMembers(ticketId: string) {
    return this.members.filter((m) => m.ticketId === ticketId);
  }
  async addMember(ticketId: string, userId: string, addedById: string) {
    if (this.members.some((m) => m.ticketId === ticketId && m.userId === userId)) return false;
    this.members.push({ id: id(), ticketId, userId, addedById, createdAt: new Date() });
    return true;
  }
  async removeMember(ticketId: string, userId: string) {
    const before = this.members.length;
    this.members = this.members.filter((m) => !(m.ticketId === ticketId && m.userId === userId));
    return this.members.length < before;
  }
  async addEvent(ticketId: string, guildId: string, type: string, actorId: string | null, data: Record<string, unknown> = {}) {
    this.events.push({ id: id(), ticketId, guildId, type, actorId, data: JSON.stringify(data), createdAt: new Date() });
  }
  async listEvents(ticketId: string) {
    return this.events.filter((e) => e.ticketId === ticketId);
  }
  async addNote(ticketId: string, guildId: string, authorId: string, content: string) {
    const note: TicketNote = { id: id(), ticketId, guildId, authorId, content, createdAt: new Date() };
    this.notes.push(note);
    return note;
  }
  async listNotes(ticketId: string) {
    return this.notes.filter((n) => n.ticketId === ticketId);
  }
  async saveTranscript(input: Parameters<TicketRepository['saveTranscript']>[0]) {
    const transcript: TicketTranscript = { id: id(), createdAt: new Date(), ...input };
    this.transcripts.push(transcript);
    return transcript;
  }
  async latestTranscript(ticketId: string) {
    return [...this.transcripts].reverse().find((t) => t.ticketId === ticketId) ?? null;
  }
  async purgeExpiredTranscripts(now: Date) {
    const before = this.transcripts.length;
    this.transcripts = this.transcripts.filter((t) => !t.expiresAt || t.expiresAt >= now);
    return before - this.transcripts.length;
  }
}

export class MemoryCaseRepository implements CaseRepository {
  cases: ModerationCase[] = [];
  constructor(private readonly counters: MemoryCounterRepository) {}
  async create(input: CaseCreate) {
    const row: ModerationCase = {
      id: id(),
      caseNumber: this.counters.nextSync(input.guildId, 'case'),
      active: true,
      createdAt: new Date(),
      ...input,
      durationSec: input.durationSec ?? null,
      expiresAt: input.expiresAt ?? null,
    };
    this.cases.push(row);
    return row;
  }
  async get(guildId: string, caseNumber: number) {
    return this.cases.find((c) => c.guildId === guildId && c.caseNumber === caseNumber) ?? null;
  }
  async listForTarget(guildId: string, targetId: string, options: { action?: string; activeOnly?: boolean; limit?: number } = {}) {
    return this.cases
      .filter((c) => c.guildId === guildId && c.targetId === targetId && (!options.action || c.action === options.action) && (!options.activeOnly || c.active))
      .sort((a, b) => b.caseNumber - a.caseNumber)
      .slice(0, options.limit ?? 25);
  }
  async deactivate(guildId: string, caseNumber: number) {
    const row = this.cases.find((c) => c.guildId === guildId && c.caseNumber === caseNumber && c.active);
    if (!row) return false;
    row.active = false;
    return true;
  }
}

export class MemoryGiveawayRepository implements GiveawayRepository {
  giveaways: Giveaway[] = [];
  entries: GiveawayEntry[] = [];
  async create(input: GiveawayCreate) {
    const giveaway: Giveaway = {
      id: id(),
      ...input,
      eligibleRoleIds: input.eligibleRoleIds.join(','),
      messageId: null,
      status: 'ACTIVE',
      winnerIds: '',
      createdAt: new Date(),
      endedAt: null,
    };
    this.giveaways.push(giveaway);
    return { ...giveaway };
  }
  async get(giveawayId: string) {
    const found = this.giveaways.find((g) => g.id === giveawayId);
    return found ? { ...found } : null;
  }
  async setMessage(giveawayId: string, messageId: string) {
    const found = this.giveaways.find((g) => g.id === giveawayId);
    if (found) found.messageId = messageId;
  }
  async listActive() {
    return this.giveaways.filter((g) => g.status === 'ACTIVE').map((g) => ({ ...g }));
  }
  async listByGuild(guildId: string, limit: number) {
    return this.giveaways.filter((g) => g.guildId === guildId).slice(-limit);
  }
  async addEntry(giveawayId: string, userId: string) {
    if (this.entries.some((e) => e.giveawayId === giveawayId && e.userId === userId)) return false;
    this.entries.push({ id: id(), giveawayId, userId, createdAt: new Date() });
    return true;
  }
  async removeEntry(giveawayId: string, userId: string) {
    const before = this.entries.length;
    this.entries = this.entries.filter((e) => !(e.giveawayId === giveawayId && e.userId === userId));
    return this.entries.length < before;
  }
  async listEntries(giveawayId: string) {
    return this.entries.filter((e) => e.giveawayId === giveawayId);
  }
  async countEntries(giveawayId: string) {
    return (await this.listEntries(giveawayId)).length;
  }
  async finish(giveawayId: string, status: 'ENDED' | 'CANCELLED', winnerIds: string[], options: { reroll?: boolean } = {}) {
    const found = this.giveaways.find((g) => g.id === giveawayId && g.status === (options.reroll ? 'ENDED' : 'ACTIVE'));
    if (!found) return null;
    Object.assign(found, { status, winnerIds: winnerIds.join(','), endedAt: new Date() });
    return { ...found };
  }
}

export class MemoryPlaylistRepository implements PlaylistRepository {
  playlists: Playlist[] = [];
  async create(input: Parameters<PlaylistRepository['create']>[0]) {
    if (this.playlists.some((p) => p.guildId === input.guildId && p.url === input.url)) return null;
    const playlist: Playlist = { id: id(), channelId: null, messageId: null, createdAt: new Date(), ...input };
    this.playlists.push(playlist);
    return playlist;
  }
  async get(guildId: string, playlistId: string) {
    return this.playlists.find((p) => p.guildId === guildId && p.id === playlistId) ?? null;
  }
  async list(guildId: string) {
    return this.playlists.filter((p) => p.guildId === guildId);
  }
  async setMessage(playlistId: string, channelId: string, messageId: string) {
    const found = this.playlists.find((p) => p.id === playlistId);
    if (found) Object.assign(found, { channelId, messageId });
  }
  async remove(guildId: string, playlistId: string) {
    const before = this.playlists.length;
    this.playlists = this.playlists.filter((p) => !(p.guildId === guildId && p.id === playlistId));
    return this.playlists.length < before;
  }
}

export class MemoryBoostRepository implements BoostRepository {
  seen = new Set<string>();
  async recordIfNew(guildId: string, userId: string, premiumSince: Date) {
    const key = `${guildId}:${userId}:${premiumSince.getTime()}`;
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    return true;
  }
}

export function createMemoryOceanRepositories() {
  const counters = new MemoryCounterRepository();
  return {
    settings: new MemorySettingsRepository(),
    resources: new MemoryResourceRepository(),
    counters,
    tickets: new MemoryTicketRepository(counters),
    cases: new MemoryCaseRepository(counters),
    giveaways: new MemoryGiveawayRepository(),
    playlists: new MemoryPlaylistRepository(),
    boosts: new MemoryBoostRepository(),
  } satisfies OceanRepositories;
}
