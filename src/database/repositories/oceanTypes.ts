import type {
  BoostRecord,
  Giveaway,
  GiveawayEntry,
  GuildResource,
  ModerationCase,
  Playlist,
  Ticket,
  TicketEvent,
  TicketMember,
  TicketNote,
  TicketTranscript,
} from '@prisma/client';

export type {
  BoostRecord,
  Giveaway,
  GiveawayEntry,
  GuildResource,
  ModerationCase,
  Playlist,
  Ticket,
  TicketEvent,
  TicketMember,
  TicketNote,
  TicketTranscript,
};

export interface StoredSettings {
  data: string;
  version: number;
}

export interface SettingsRepository {
  get(guildId: string): Promise<StoredSettings | null>;
  save(guildId: string, data: string): Promise<StoredSettings>;
}

export type ResourceType = 'CATEGORY' | 'TEXT' | 'VOICE' | 'ROLE' | 'MESSAGE';

export interface ResourceRepository {
  list(guildId: string): Promise<GuildResource[]>;
  get(guildId: string, key: string): Promise<GuildResource | null>;
  set(guildId: string, key: string, type: ResourceType, discordId: string, channelId?: string | null): Promise<GuildResource>;
  remove(guildId: string, key: string): Promise<boolean>;
}

export interface CounterRepository {
  /** Atomically increments and returns the next value of a per-guild counter (first value: 1). */
  next(guildId: string, name: string): Promise<number>;
  peek(guildId: string, name: string): Promise<number>;
}

export type TicketUpdate = Partial<
  Pick<
    Ticket,
    | 'status'
    | 'priority'
    | 'claimedById'
    | 'artistName'
    | 'trackName'
    | 'demoLinks'
    | 'attachmentCount'
    | 'collaborators'
    | 'submissionNotes'
    | 'reviewChannelId'
    | 'reviewMessageId'
    | 'archivedAt'
    | 'deletedAt'
    | 'channelId'
  >
>;

export type CreateTicketResult = { ok: true; ticket: Ticket } | { ok: false; reason: 'LIMIT'; open: Ticket[] };

export interface TicketRepository {
  /**
   * Atomically checks the owner's active ticket count, allocates the next ticket
   * number and inserts the ticket. Concurrent calls never share a number and never
   * exceed `maxActive`.
   */
  createIfUnderLimit(guildId: string, ownerId: string, maxActive: number): Promise<CreateTicketResult>;
  findById(id: string): Promise<Ticket | null>;
  findByChannel(channelId: string): Promise<Ticket | null>;
  findByNumber(guildId: string, number: number): Promise<Ticket | null>;
  listOpen(guildId: string): Promise<Ticket[]>;
  listOpenByOwner(guildId: string, ownerId: string): Promise<Ticket[]>;
  /** Every ticket with a live channel (open or archived), across all guilds. Used for restart reconciliation. */
  listWithChannels(guildId: string): Promise<Ticket[]>;
  lastCreatedByOwner(guildId: string, ownerId: string): Promise<Ticket | null>;
  update(id: string, data: TicketUpdate): Promise<Ticket | null>;
  /** Compare-and-set close: returns null when the ticket was already closed. */
  close(id: string, data: { closedById: string; closeReason: string | null }): Promise<Ticket | null>;
  /** Compare-and-set reopen: returns null when the ticket was not closed. */
  reopen(id: string): Promise<Ticket | null>;

  listMembers(ticketId: string): Promise<TicketMember[]>;
  addMember(ticketId: string, userId: string, addedById: string): Promise<boolean>;
  removeMember(ticketId: string, userId: string): Promise<boolean>;

  addEvent(ticketId: string, guildId: string, type: string, actorId: string | null, data?: Record<string, unknown>): Promise<void>;
  listEvents(ticketId: string): Promise<TicketEvent[]>;
  addNote(ticketId: string, guildId: string, authorId: string, content: string): Promise<TicketNote>;
  listNotes(ticketId: string): Promise<TicketNote[]>;

  saveTranscript(input: { ticketId: string; guildId: string; filename: string; html: string; messageCount: number; expiresAt: Date | null }): Promise<TicketTranscript>;
  latestTranscript(ticketId: string): Promise<TicketTranscript | null>;
  purgeExpiredTranscripts(now: Date): Promise<number>;
}

export interface CaseCreate {
  guildId: string;
  action: string;
  targetId: string;
  targetTag: string | null;
  moderatorId: string;
  reason: string | null;
  durationSec?: number | null;
  expiresAt?: Date | null;
}

export interface CaseRepository {
  /** Allocates the next case number and stores the case atomically. */
  create(input: CaseCreate): Promise<ModerationCase>;
  get(guildId: string, caseNumber: number): Promise<ModerationCase | null>;
  listForTarget(guildId: string, targetId: string, options?: { action?: string; activeOnly?: boolean; limit?: number }): Promise<ModerationCase[]>;
  deactivate(guildId: string, caseNumber: number): Promise<boolean>;
}

export interface GiveawayCreate {
  guildId: string;
  channelId: string;
  title: string;
  prize: string;
  winnerCount: number;
  endsAt: Date;
  eligibleRoleIds: string[];
  hostId: string;
}

export interface GiveawayRepository {
  create(input: GiveawayCreate): Promise<Giveaway>;
  get(id: string): Promise<Giveaway | null>;
  setMessage(id: string, messageId: string): Promise<void>;
  listActive(): Promise<Giveaway[]>;
  listByGuild(guildId: string, limit: number): Promise<Giveaway[]>;
  addEntry(giveawayId: string, userId: string): Promise<boolean>;
  removeEntry(giveawayId: string, userId: string): Promise<boolean>;
  listEntries(giveawayId: string): Promise<GiveawayEntry[]>;
  countEntries(giveawayId: string): Promise<number>;
  /** Compare-and-set from ACTIVE (or ENDED when `reroll`) to the given status. */
  finish(id: string, status: 'ENDED' | 'CANCELLED', winnerIds: string[], options?: { reroll?: boolean }): Promise<Giveaway | null>;
}

export interface PlaylistRepository {
  create(input: { guildId: string; title: string; url: string; platform: string; description: string | null; addedById: string }): Promise<Playlist | null>;
  get(guildId: string, id: string): Promise<Playlist | null>;
  list(guildId: string): Promise<Playlist[]>;
  setMessage(id: string, channelId: string, messageId: string): Promise<void>;
  remove(guildId: string, id: string): Promise<boolean>;
}

export interface BoostRepository {
  /** Returns true only the first time a given boost (member + start time) is seen. */
  recordIfNew(guildId: string, userId: string, premiumSince: Date): Promise<boolean>;
}

export interface OceanRepositories {
  settings: SettingsRepository;
  resources: ResourceRepository;
  counters: CounterRepository;
  tickets: TicketRepository;
  cases: CaseRepository;
  giveaways: GiveawayRepository;
  playlists: PlaylistRepository;
  boosts: BoostRepository;
}
