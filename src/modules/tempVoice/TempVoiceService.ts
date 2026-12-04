import {
  ChannelType,
  OverwriteType,
  PermissionFlagsBits,
  type CategoryChannel,
  type Guild,
  type GuildMember,
  type OverwriteResolvable,
  type TextChannel,
  type VoiceBasedChannel,
  type VoiceChannel,
  type VoiceState,
} from 'discord.js';
import {
  COLORS,
  LEGACY_TEMP_VOICE_CATEGORY_NAMES,
  LEGACY_TEMP_VOICE_CREATOR_NAMES,
  MAX_ROOM_OVERWRITES,
  TEMP_VOICE_CATEGORY_NAME,
  TEMP_VOICE_CREATOR_NAME,
} from '../../config/constants';
import { isBotOwner } from '../../config/owners';
import type { TempVoiceConfig, TempVoiceRepository, TempVoiceRoom } from '../../database/repositories/types';
import type { SelfActionRegistry } from '../../services/SelfActionRegistry';
import { KeyedMutex, KeyedSemaphore } from '../../utils/async';
import { BoundedTtlMap } from '../../utils/collections';
import { describeError, isUnknownResource } from '../../utils/discordErrors';
import { channelMention, userMention } from '../../utils/format';
import type { Logger } from '../../utils/logger';
import { TimerRegistry } from '../../utils/timers';
import { brandEmbed } from '../logging/embeds';
import { JoinTracker, pickSuccessor } from './JoinTracker';
import { buildEntryRequestButtons, buildHubPanel, buildRoomWelcome, HUB_CHANNEL_NAME, LEGACY_HUB_CHANNEL_NAMES } from './panel';
import { buildRoomName } from './roomNaming';
import { computeRoomOverwrites, toOverwriteOptions, type BaseOverwrite, type RoomPermissionState } from './roomPermissions';

export interface VoiceLogSink {
  (guildId: string, embed: ReturnType<typeof brandEmbed>): void;
}

export interface TempVoiceSetupOptions {
  categoryId?: string;
  emptyDeleteDelaySec: number;
  ownerGraceSec: number;
  maxRoomsPerMember: number;
  defaultUserLimit: number;
  /** Create the persistent control panel channel (default true). */
  panel?: boolean;
}

export interface TempVoiceSetupResult {
  config: TempVoiceConfig;
  createdCategory: boolean;
  createdCreator: boolean;
  panel: PanelResult;
}

export interface PanelResult {
  channelId: string | null;
  created: boolean;
  error: string | null;
}

export type TransferResult =
  | { ok: true; previousOwnerId: string; newOwnerId: string }
  | { ok: false; reason: 'NO_ROOM' | 'OWNER_CHANGED' | 'NOT_IN_ROOM' | 'SAME_OWNER' };

/** How long a `/voice pull` pass stays valid; the move itself takes well under a second. */
const ENTRY_PASS_TTL_MS = 30_000;
const INTRUDER_WARNING_COOLDOWN_MS = 15_000;
/** The warning (with the owner's Allow / Deny buttons) removes itself after this delay. */
export const INTRUDER_WARNING_TTL_MS = 60_000;

const REQUIRED_VOICE_PERMISSIONS: Array<[bigint, string]> = [
  [PermissionFlagsBits.ManageChannels, 'Manage Channels'],
  [PermissionFlagsBits.ManageRoles, 'Manage Roles'],
  [PermissionFlagsBits.MoveMembers, 'Move Members'],
  [PermissionFlagsBits.ViewChannel, 'View Channels'],
  [PermissionFlagsBits.Connect, 'Connect'],
];

/**
 * Lifecycle of join-to-create rooms: creation, empty-room cleanup, ownership
 * hand-over and restart recovery. The in-memory room index is authoritative
 * for event handling and is rebuilt from the database on startup.
 */
export class TempVoiceService {
  private readonly configs = new Map<string, TempVoiceConfig | null>();
  private readonly rooms = new Map<string, TempVoiceRoom>();
  private readonly joins = new JoinTracker();
  private readonly timers: TimerRegistry;
  private readonly userLocks = new KeyedMutex();
  private readonly roomLocks = new KeyedMutex();
  private readonly creationSlots: KeyedSemaphore;
  private readonly permissionWarnings = new BoundedTtlMap<string, true>(1_000, 10 * 60 * 1000);
  /** One-time entry passes into locked rooms, granted by `/voice pull` just before the bot moves someone in. */
  private readonly entryPasses = new BoundedTtlMap<string, true>(5_000, ENTRY_PASS_TTL_MS);
  /** Limits the chat warning for repeated join attempts; the disconnect itself always happens. */
  private readonly intruderWarnings = new BoundedTtlMap<string, true>(5_000, INTRUDER_WARNING_COOLDOWN_MS);
  private logSink: VoiceLogSink | null = null;
  private nameTemplate: (guildId: string) => Promise<string | undefined> = async () => undefined;

  constructor(
    private readonly repo: TempVoiceRepository,
    private readonly selfActions: SelfActionRegistry,
    private readonly logger: Logger,
    options: { creationConcurrency: number },
  ) {
    this.creationSlots = new KeyedSemaphore(options.creationConcurrency);
    this.timers = new TimerRegistry((key, error) => this.logger.error({ err: error, key }, 'Temp voice timer failed'));
  }

  /** Per-guild room name template (`{username}'s Channel` by default). */
  setNameTemplateResolver(resolver: (guildId: string) => Promise<string | undefined>): void {
    this.nameTemplate = resolver;
  }

  /** Updates timing/limit settings without touching channels (used by /settings). */
  async updateSettings(
    guildId: string,
    patch: Partial<Pick<TempVoiceConfig, 'emptyDeleteDelaySec' | 'ownerGraceSec' | 'maxRoomsPerMember' | 'defaultUserLimit'>>,
  ): Promise<TempVoiceConfig | null> {
    const current = await this.repo.getConfig(guildId);
    if (!current) return null;
    const config = await this.repo.upsertConfig(guildId, {
      categoryId: current.categoryId,
      creatorChannelId: current.creatorChannelId,
      emptyDeleteDelaySec: patch.emptyDeleteDelaySec ?? current.emptyDeleteDelaySec,
      ownerGraceSec: patch.ownerGraceSec ?? current.ownerGraceSec,
      maxRoomsPerMember: patch.maxRoomsPerMember ?? current.maxRoomsPerMember,
      defaultUserLimit: patch.defaultUserLimit ?? current.defaultUserLimit,
    });
    if (!current.enabled) await this.repo.setConfigEnabled(guildId, false);
    this.configs.set(guildId, current.enabled ? config : { ...config, enabled: false });
    return config;
  }

  setLogSink(sink: VoiceLogSink): void {
    this.logSink = sink;
  }

  private log(guildId: string, embed: ReturnType<typeof brandEmbed>): void {
    this.logSink?.(guildId, embed);
  }

  // ───────────────────────────── configuration ─────────────────────────────

  async getConfig(guildId: string): Promise<TempVoiceConfig | null> {
    if (this.configs.has(guildId)) return this.configs.get(guildId) ?? null;
    const config = await this.repo.getConfig(guildId);
    this.configs.set(guildId, config);
    return config;
  }

  missingPermissions(guild: Guild): string[] {
    const me = guild.members.me;
    if (!me) return REQUIRED_VOICE_PERMISSIONS.map(([, label]) => label);
    return REQUIRED_VOICE_PERMISSIONS.filter(([flag]) => !me.permissions.has(flag)).map(([, label]) => label);
  }

  /** Creates or reuses the temp voice category and creator channel (idempotent). */
  async setup(guild: Guild, options: TempVoiceSetupOptions): Promise<TempVoiceSetupResult> {
    return this.userLocks.run(`setup:${guild.id}`, async () => {
      const existing = await this.repo.getConfig(guild.id);
      let createdCategory = false;
      let createdCreator = false;

      let category: CategoryChannel | null = null;
      for (const id of [options.categoryId, existing?.categoryId]) {
        if (!id) continue;
        const channel = guild.channels.cache.get(id) ?? (await guild.channels.fetch(id).catch(() => null));
        if (channel?.type === ChannelType.GuildCategory) {
          category = channel;
          break;
        }
      }
      const categoryNames = [TEMP_VOICE_CATEGORY_NAME, ...LEGACY_TEMP_VOICE_CATEGORY_NAMES];
      category ??=
        guild.channels.cache.find(
          (channel): channel is CategoryChannel => channel.type === ChannelType.GuildCategory && channel.name === TEMP_VOICE_CATEGORY_NAME,
        ) ??
        guild.channels.cache.find(
          (channel): channel is CategoryChannel => channel.type === ChannelType.GuildCategory && categoryNames.includes(channel.name),
        ) ??
        null;
      if (!category) {
        category = await guild.channels.create({
          name: TEMP_VOICE_CATEGORY_NAME,
          type: ChannelType.GuildCategory,
          reason: 'Ocean temporary voice channel setup',
        });
        this.selfActions.register(guild.id, 'CHANNEL_CREATE', category.id);
        createdCategory = true;
      } else {
        await this.renameLegacy(guild, category, LEGACY_TEMP_VOICE_CATEGORY_NAMES, TEMP_VOICE_CATEGORY_NAME);
      }

      let creator: VoiceChannel | null = null;
      if (existing?.creatorChannelId) {
        const channel =
          guild.channels.cache.get(existing.creatorChannelId) ??
          (await guild.channels.fetch(existing.creatorChannelId).catch(() => null));
        if (channel?.type === ChannelType.GuildVoice) creator = channel;
      }
      const creatorNames = [TEMP_VOICE_CREATOR_NAME, ...LEGACY_TEMP_VOICE_CREATOR_NAMES];
      creator ??=
        category.children.cache.find(
          (channel): channel is VoiceChannel => channel.type === ChannelType.GuildVoice && channel.name === TEMP_VOICE_CREATOR_NAME,
        ) ??
        category.children.cache.find(
          (channel): channel is VoiceChannel => channel.type === ChannelType.GuildVoice && creatorNames.includes(channel.name),
        ) ??
        null;
      if (!creator) {
        creator = await guild.channels.create({
          name: TEMP_VOICE_CREATOR_NAME,
          type: ChannelType.GuildVoice,
          parent: category.id,
          reason: 'Ocean create-channel lobby',
        });
        this.selfActions.register(guild.id, 'CHANNEL_CREATE', creator.id);
        createdCreator = true;
      } else {
        if (creator.parentId !== category.id) {
          this.selfActions.register(guild.id, 'CHANNEL_UPDATE', creator.id);
          await creator.setParent(category.id, { lockPermissions: true });
        }
        await this.renameLegacy(guild, creator, LEGACY_TEMP_VOICE_CREATOR_NAMES, TEMP_VOICE_CREATOR_NAME);
      }

      const config = await this.repo.upsertConfig(guild.id, {
        categoryId: category.id,
        creatorChannelId: creator.id,
        emptyDeleteDelaySec: options.emptyDeleteDelaySec,
        ownerGraceSec: options.ownerGraceSec,
        maxRoomsPerMember: options.maxRoomsPerMember,
        defaultUserLimit: options.defaultUserLimit,
      });
      this.configs.set(guild.id, config);
      const panel = await this.ensurePanel(guild, config, { create: options.panel ?? true });
      return { config: this.configs.get(guild.id) ?? config, createdCategory, createdCreator, panel };
    });
  }

  /** Channels from earlier versions carry an old name; they are ours, so they get the current one. */
  private async renameLegacy(
    guild: Guild,
    channel: { id: string; name: string; setName(name: string, reason?: string): Promise<unknown> },
    legacyNames: readonly string[],
    name: string,
  ): Promise<void> {
    if (!legacyNames.includes(channel.name)) return;
    this.selfActions.register(guild.id, 'CHANNEL_UPDATE', channel.id);
    await channel
      .setName(name, 'Ocean: channel moved to its new name')
      .catch((error: unknown) => this.logger.warn({ err: error, guildId: guild.id, channelId: channel.id }, 'Could not rename legacy channel'));
  }

  /**
   * Creates or refreshes the persistent control panel: a read-only text channel
   * in the temp voice category holding one message with room controls. An
   * existing message is edited in place, so there is never more than one.
   */
  async ensurePanel(guild: Guild, config: TempVoiceConfig, options: { create: boolean }): Promise<PanelResult> {
    try {
      let channel: TextChannel | null = null;
      if (config.panelChannelId) {
        const stored = guild.channels.cache.get(config.panelChannelId) ?? (await guild.channels.fetch(config.panelChannelId).catch(() => null));
        if (stored?.type === ChannelType.GuildText) channel = stored;
      }
      const category = this.categoryFor(guild, config);
      let created = false;
      if (!channel && options.create) {
        channel =
          category?.children.cache.find(
            (child): child is TextChannel =>
              child.type === ChannelType.GuildText && (child.name === HUB_CHANNEL_NAME || LEGACY_HUB_CHANNEL_NAMES.includes(child.name)),
          ) ?? null;
        if (!channel) {
          channel = await guild.channels.create({
            name: HUB_CHANNEL_NAME,
            type: ChannelType.GuildText,
            parent: category?.id ?? null,
            topic: 'Manage your temporary voice channel with the buttons here: lock, hide, limit, kick, block, transfer, close.',
            permissionOverwrites: this.panelOverwrites(guild, category),
            reason: 'Ocean voice channel control panel',
          });
          this.selfActions.register(guild.id, 'CHANNEL_CREATE', channel.id);
          created = true;
        }
      }
      if (!channel) return { channelId: null, created: false, error: null };
      // Channels from earlier versions get the current name; a name chosen by the server is kept.
      if (LEGACY_HUB_CHANNEL_NAMES.includes(channel.name)) {
        await channel.setName(HUB_CHANNEL_NAME, 'Ocean: panel channel moved to its new name').catch((error: unknown) =>
          this.logger.warn({ err: error, guildId: guild.id }, 'Could not rename panel channel'),
        );
      }

      const payload = { ...buildHubPanel(config.creatorChannelId), allowedMentions: { parse: [] as [] } };
      const existing =
        config.panelMessageId && config.panelChannelId === channel.id
          ? await channel.messages.fetch(config.panelMessageId).catch(() => null)
          : null;
      const message = existing ? await existing.edit(payload) : await channel.send(payload);
      await this.repo.setPanel(guild.id, channel.id, message.id);
      this.configs.set(guild.id, { ...config, panelChannelId: channel.id, panelMessageId: message.id });
      return { channelId: channel.id, created, error: null };
    } catch (error) {
      this.logger.warn({ err: error, guildId: guild.id }, 'Could not set up the voice control panel');
      return { channelId: null, created: false, error: describeError(error) };
    }
  }

  /** Category visibility is inherited; members can read the panel but not post in it. */
  private panelOverwrites(guild: Guild, category: CategoryChannel | null): OverwriteResolvable[] {
    const readOnly =
      PermissionFlagsBits.SendMessages |
      PermissionFlagsBits.AddReactions |
      PermissionFlagsBits.CreatePublicThreads |
      PermissionFlagsBits.CreatePrivateThreads |
      PermissionFlagsBits.SendMessagesInThreads;
    const inherited = category ? this.categoryOverwrites(category).filter((o) => o.type === OverwriteType.Role) : [];
    const everyone = inherited.find((o) => o.id === guild.roles.everyone.id);
    const roles = inherited
      .filter((o) => o.id !== guild.roles.everyone.id)
      .map((o) => ({ id: o.id, type: OverwriteType.Role, allow: o.allow & ~readOnly, deny: o.deny }));
    return [
      ...roles,
      { id: guild.roles.everyone.id, type: OverwriteType.Role, allow: (everyone?.allow ?? 0n) & ~readOnly, deny: (everyone?.deny ?? 0n) | readOnly },
      {
        id: guild.members.me?.id ?? guild.client.user.id,
        type: OverwriteType.Member,
        allow:
          PermissionFlagsBits.ViewChannel | PermissionFlagsBits.SendMessages | PermissionFlagsBits.EmbedLinks | PermissionFlagsBits.ReadMessageHistory,
      },
    ];
  }

  // ───────────────────────────── room index ─────────────────────────────

  getRoom(channelId: string | null | undefined): TempVoiceRoom | undefined {
    return channelId ? this.rooms.get(channelId) : undefined;
  }

  roomsOwnedBy(guildId: string, userId: string): TempVoiceRoom[] {
    return [...this.rooms.values()].filter((room) => room.guildId === guildId && room.ownerId === userId);
  }

  activeRoomCount(guildId?: string): number {
    if (!guildId) return this.rooms.size;
    let count = 0;
    for (const room of this.rooms.values()) if (room.guildId === guildId) count++;
    return count;
  }

  async updateRoom(channelId: string, data: Parameters<TempVoiceRepository['updateRoom']>[1]): Promise<TempVoiceRoom | null> {
    const updated = await this.repo.updateRoom(channelId, data);
    if (updated) this.rooms.set(channelId, updated);
    return updated;
  }

  // ───────────────────────────── voice events ─────────────────────────────

  async handleVoiceStateUpdate(oldState: VoiceState, newState: VoiceState): Promise<void> {
    if (oldState.channelId === newState.channelId) return;
    const member = newState.member ?? oldState.member;
    if (!member) return;
    const guild = newState.guild;

    if (oldState.channelId) await this.onLeave(guild, oldState.channelId, member);
    if (newState.channelId) await this.onJoin(guild, newState.channelId, member);
  }

  private async onJoin(guild: Guild, channelId: string, member: GuildMember): Promise<void> {
    const room = this.rooms.get(channelId);
    if (room) {
      this.timers.cancel(`delete:${channelId}`);
      if (await this.rejectIfNotAdmitted(guild, room, member)) return;
      this.joins.join(channelId, member.id);
      if (member.id === room.ownerId && this.timers.cancel(`transfer:${channelId}`)) {
        await this.updateRoom(channelId, { ownerLeftAt: null });
      }
      return;
    }
    const config = await this.getConfig(guild.id);
    if (config?.enabled && channelId === config.creatorChannelId && !member.user.bot) {
      await this.createRoomFor(member, config);
    }
  }

  private async onLeave(guild: Guild, channelId: string, member: GuildMember): Promise<void> {
    const room = this.rooms.get(channelId);
    if (!room) return;
    this.joins.leave(channelId, member.id);
    const channel = this.voiceChannel(guild, channelId);
    if (!channel) {
      await this.forgetRoom(channelId);
      return;
    }
    const config = await this.getConfig(guild.id);
    if (this.humanCount(channel) === 0) {
      this.scheduleDeletion(guild, channelId, (config?.emptyDeleteDelaySec ?? 10) * 1000);
      return;
    }
    if (member.id === room.ownerId) {
      await this.updateRoom(channelId, { ownerLeftAt: new Date() });
      this.scheduleTransfer(guild, channelId, (config?.ownerGraceSec ?? 30) * 1000);
    }
  }

  // ───────────────────────────── locked rooms ─────────────────────────────

  /** Lets one member into a locked room once, for a bot move made by `/voice pull`. */
  grantEntryPass(channelId: string, userId: string): void {
    this.entryPasses.set(`${channelId}:${userId}`, true);
  }

  revokeEntryPass(channelId: string, userId: string): void {
    this.entryPasses.delete(`${channelId}:${userId}`);
  }

  /**
   * Whether a member may be in a locked room. Discord lets Administrators and the
   * server owner ignore channel permissions, so the lock is enforced here as well:
   * only the owner, members with a personal Connect allow (`/voice permit`, or inside
   * when the room was locked) and members pulled in with `/voice pull` may stay.
   */
  isAdmitted(room: TempVoiceRoom, channel: VoiceBasedChannel, member: GuildMember): boolean {
    if (!room.locked) return true;
    if (member.id === room.ownerId || member.user.bot || isBotOwner(member.id)) return true;
    const overwrite = channel.permissionOverwrites.cache.get(member.id);
    if (overwrite?.type === OverwriteType.Member && (overwrite.allow.bitfield & PermissionFlagsBits.Connect) !== 0n) return true;
    const key = `${channel.id}:${member.id}`;
    if (this.entryPasses.has(key)) {
      this.entryPasses.delete(key);
      return true;
    }
    return false;
  }

  /**
   * Moves a member who entered a locked room without permission to the creator
   * channel, which opens a room of their own (or sends them back to the one they
   * already have). Without a usable creator channel they are disconnected instead.
   * Either way they are warned in the room chat.
   */
  private async rejectIfNotAdmitted(guild: Guild, room: TempVoiceRoom, member: GuildMember): Promise<boolean> {
    const channel = this.voiceChannel(guild, room.channelId);
    if (!channel || this.isAdmitted(room, channel, member)) return false;
    const config = await this.getConfig(guild.id);
    const creator = config?.enabled ? this.voiceChannel(guild, config.creatorChannelId) : null;
    let movedToCreator = false;
    try {
      if (creator) {
        await member.voice.setChannel(creator, 'Ocean: entered a locked channel without permission, moved to their own channel');
        movedToCreator = true;
      } else {
        await member.voice.disconnect('Ocean: entered a locked channel without permission');
      }
    } catch (error) {
      this.logger.warn({ err: error, channelId: channel.id, userId: member.id }, 'Could not remove member from locked channel');
      return false;
    }

    const warnKey = `${channel.id}:${member.id}`;
    if (!this.intruderWarnings.has(warnKey)) {
      this.intruderWarnings.set(warnKey, true);
      const warning = await channel
        .send({
          content: `${userMention(member.id)} ${userMention(room.ownerId)}`,
          embeds: [
            brandEmbed(COLORS.critical)
              .setTitle('This Channel Is Locked')
              .setDescription(
                `${userMention(member.id)}, only members permitted by the channel owner can join this channel.\n` +
                  (movedToCreator ? 'You have been moved to your own private channel.\n' : '') +
                  `${userMention(room.ownerId)}, use the buttons below to let this member in or turn them away.`,
              )
              .setFooter({ text: 'Ocean • This message will be deleted in 1 minute' }),
          ],
          components: [buildEntryRequestButtons(channel.id, member.id)],
          allowedMentions: { users: [member.id, room.ownerId] },
        })
        .catch(() => null);
      if (warning) {
        this.timers.schedule(`warning:${warning.id}`, INTRUDER_WARNING_TTL_MS, async () => {
          await warning.delete().catch(() => undefined);
        });
      }
    }
    this.log(
      guild.id,
      brandEmbed(COLORS.warning)
        .setTitle('Unauthorized Entry to Locked Channel')
        .setDescription(`${userMention(member.id)} entered ${channelMention(channel.id)} without permission and was ${
          movedToCreator ? 'moved to the create-channel lobby' : 'disconnected'
        }.`),
    );
    return true;
  }

  // ───────────────────────────── creation ─────────────────────────────

  /** Creates a room for a member waiting in the creator channel. Safe to call concurrently. */
  async createRoomFor(member: GuildMember, config: TempVoiceConfig): Promise<VoiceChannel | null> {
    const guild = member.guild;
    return this.userLocks.run(`create:${guild.id}:${member.id}`, () =>
      this.creationSlots.run(guild.id, async () => {
        // State may have changed while waiting for the lock.
        if (member.voice.channelId !== config.creatorChannelId) return null;

        const missing = this.missingPermissions(guild);
        if (missing.length > 0) {
          this.warnMissingPermissions(guild, missing);
          return null;
        }

        const owned = this.roomsOwnedBy(guild.id, member.id).filter((room) => this.voiceChannel(guild, room.channelId));
        if (owned.length >= config.maxRoomsPerMember) {
          const existing = owned[0] ? this.voiceChannel(guild, owned[0].channelId) : null;
          if (existing) await member.voice.setChannel(existing, 'Ocean: moved to their existing channel').catch(() => undefined);
          return null;
        }

        const category = this.categoryFor(guild, config);
        const name = buildRoomName(member.displayName, (await this.nameTemplate(guild.id).catch(() => undefined)) ?? undefined);
        const permissionState: RoomPermissionState = {
          everyoneRoleId: guild.roles.everyone.id,
          botId: guild.members.me?.id ?? guild.client.user.id,
          ownerId: member.id,
          locked: false,
          hidden: false,
          categoryOverwrites: category ? this.categoryOverwrites(category) : [],
          allowedUserIds: [],
          blockedUserIds: [],
          connectedUserIds: [],
        };

        let channel: VoiceChannel;
        try {
          channel = await guild.channels.create({
            name,
            type: ChannelType.GuildVoice,
            parent: category?.id ?? null,
            userLimit: config.defaultUserLimit,
            permissionOverwrites: toOverwriteOptions(computeRoomOverwrites(permissionState)),
            reason: `Ocean: temporary voice channel for ${member.user.tag}`,
          });
        } catch (error) {
          this.logger.warn({ err: error, guildId: guild.id, userId: member.id }, 'Could not create temporary voice channel');
          return null;
        }
        this.selfActions.register(guild.id, 'CHANNEL_CREATE', channel.id);

        let room: TempVoiceRoom | null;
        try {
          room = await this.repo.createRoomIfUnderLimit(
            { guildId: guild.id, channelId: channel.id, ownerId: member.id, name, userLimit: config.defaultUserLimit },
            config.maxRoomsPerMember,
          );
        } catch (error) {
          this.logger.error({ err: error, guildId: guild.id }, 'Could not store temporary voice channel; rolling back the channel');
          room = null;
        }
        if (!room) {
          await this.deleteChannelSafely(guild, channel);
          return null;
        }
        this.rooms.set(channel.id, room);

        try {
          await member.voice.setChannel(channel, 'Ocean: move the owner into their channel');
          this.joins.join(channel.id, member.id);
        } catch {
          // The member left before being moved; the empty room is cleaned up normally.
          this.scheduleDeletion(guild, channel.id, config.emptyDeleteDelaySec * 1000);
        }

        // The management panel goes into the new channel's text chat; its buttons re-check authorization.
        const details = { memberCount: this.humanCount(channel), userLimit: channel.userLimit, blocked: [], allowed: [] };
        await channel
          .send({ ...buildRoomWelcome(room, channel, details), allowedMentions: { parse: [] } })
          .catch(() => undefined);

        this.log(
          guild.id,
          brandEmbed(COLORS.success)
            .setTitle('Voice Channel Created')
            .setDescription(`${channelMention(channel.id)} was created for ${userMention(member.id)}.`),
        );
        return channel;
      }),
    );
  }

  private categoryFor(guild: Guild, config: TempVoiceConfig): CategoryChannel | null {
    const category = guild.channels.cache.get(config.categoryId);
    if (category?.type === ChannelType.GuildCategory) return category;
    const creator = guild.channels.cache.get(config.creatorChannelId);
    const parent = creator && 'parent' in creator ? creator.parent : null;
    return parent?.type === ChannelType.GuildCategory ? parent : null;
  }

  private categoryOverwrites(category: CategoryChannel): BaseOverwrite[] {
    return category.permissionOverwrites.cache.map((overwrite) => ({
      id: overwrite.id,
      type: overwrite.type,
      allow: overwrite.allow.bitfield,
      deny: overwrite.deny.bitfield,
    }));
  }

  private warnMissingPermissions(guild: Guild, missing: string[]): void {
    if (this.permissionWarnings.has(guild.id)) return;
    this.permissionWarnings.set(guild.id, true);
    this.logger.warn({ guildId: guild.id, missing }, 'Bot is missing permissions for temporary voice channels');
    this.log(
      guild.id,
      brandEmbed(COLORS.warning)
        .setTitle('Missing Permissions')
        .setDescription(`A temporary voice channel could not be created. Ocean is missing: **${missing.join(', ')}**`),
    );
  }

  // ───────────────────────────── permissions ─────────────────────────────

  async permissionState(guild: Guild, room: TempVoiceRoom, channel: VoiceBasedChannel): Promise<RoomPermissionState> {
    const config = await this.getConfig(guild.id);
    const category = config ? this.categoryFor(guild, config) : null;
    const [restrictions, allowed] = await Promise.all([this.repo.listRestrictions(room.id), this.repo.listAllowed(room.id)]);
    return {
      everyoneRoleId: guild.roles.everyone.id,
      botId: guild.members.me?.id ?? guild.client.user.id,
      ownerId: room.ownerId,
      locked: room.locked,
      hidden: room.hidden,
      categoryOverwrites: category ? this.categoryOverwrites(category) : [],
      allowedUserIds: allowed.map((entry) => entry.userId),
      blockedUserIds: restrictions.map((entry) => entry.userId),
      connectedUserIds: [...channel.members.keys()],
    };
  }

  /** Overwrite count the room would have with the given modification. */
  async projectedOverwriteCount(guild: Guild, room: TempVoiceRoom, channel: VoiceBasedChannel, extraUserId: string): Promise<number> {
    const state = await this.permissionState(guild, room, channel);
    state.allowedUserIds.push(extraUserId);
    return computeRoomOverwrites(state).length;
  }

  /** Rebuilds and applies the room's complete overwrite set in one request. */
  async applyPermissions(guild: Guild, channelId: string): Promise<void> {
    const room = this.rooms.get(channelId);
    const channel = this.voiceChannel(guild, channelId);
    if (!room || !channel) return;
    const overwrites = computeRoomOverwrites(await this.permissionState(guild, room, channel));
    if (overwrites.length > MAX_ROOM_OVERWRITES + 10) throw new Error('Channel permission overwrite limit exceeded');
    this.selfActions.register(guild.id, 'OVERWRITE_UPDATE', channelId);
    await channel.permissionOverwrites.set(toOverwriteOptions(overwrites), 'Ocean: channel permissions updated');
  }

  // ───────────────────────────── deletion ─────────────────────────────

  scheduleDeletion(guild: Guild, channelId: string, delayMs: number): void {
    this.timers.schedule(`delete:${channelId}`, delayMs, () => this.deleteRoom(guild, channelId, { reason: 'empty' }).then(() => undefined));
  }

  isDeletionScheduled(channelId: string): boolean {
    return this.timers.has(`delete:${channelId}`);
  }

  isTransferScheduled(channelId: string): boolean {
    return this.timers.has(`transfer:${channelId}`);
  }

  /**
   * Deletes a tracked temp room. Untracked channels are never touched, and an
   * empty-check is repeated under the room lock unless `force` is set.
   */
  async deleteRoom(guild: Guild, channelId: string, options: { reason: 'empty' | 'owner' | 'admin'; actorId?: string }): Promise<boolean> {
    return this.roomLocks.run(`room:${channelId}`, async () => {
      const room = this.rooms.get(channelId);
      if (!room || room.guildId !== guild.id) return false;
      const config = await this.getConfig(guild.id);
      if (config && channelId === config.creatorChannelId) return false;

      const channel = this.voiceChannel(guild, channelId);
      if (channel) {
        if (options.reason === 'empty' && this.humanCount(channel) > 0) return false;
        if (options.reason !== 'empty') {
          for (const connected of channel.members.values()) {
            await connected.voice.disconnect('Ocean: channel closed').catch(() => undefined);
          }
        }
        const deleted = await this.deleteChannelSafely(guild, channel);
        if (!deleted) return false;
      }
      await this.forgetRoom(channelId);
      this.log(
        guild.id,
        brandEmbed(COLORS.muted)
          .setTitle('Voice Channel Closed')
          .setDescription(
            `**${room.name}** was closed ${options.reason === 'empty' ? 'automatically because it was empty' : `by ${userMention(options.actorId)}`}.`,
          ),
      );
      return true;
    });
  }

  private async deleteChannelSafely(guild: Guild, channel: VoiceBasedChannel): Promise<boolean> {
    this.selfActions.register(guild.id, 'CHANNEL_DELETE', channel.id);
    try {
      await channel.delete('Ocean: temporary voice channel closed');
      return true;
    } catch (error) {
      if (isUnknownResource(error)) return true;
      this.selfActions.unregister(guild.id, 'CHANNEL_DELETE', channel.id);
      this.logger.warn({ err: error, guildId: guild.id, channelId: channel.id }, 'Could not delete temporary voice channel');
      return false;
    }
  }

  private async forgetRoom(channelId: string): Promise<void> {
    this.rooms.delete(channelId);
    this.joins.clear(channelId);
    this.timers.cancel(`delete:${channelId}`);
    this.timers.cancel(`transfer:${channelId}`);
    await this.repo.deleteRoom(channelId).catch((error: unknown) => this.logger.error({ err: error, channelId }, 'Could not delete room record'));
  }

  /** A tracked room or the creator channel was deleted by someone else. */
  async handleChannelDeleted(guild: Guild, channelId: string): Promise<void> {
    if (this.rooms.has(channelId)) {
      await this.forgetRoom(channelId);
      return;
    }
    const config = await this.getConfig(guild.id);
    if (config?.panelChannelId === channelId) {
      await this.repo.setPanel(guild.id, null, null);
      this.configs.set(guild.id, { ...config, panelChannelId: null, panelMessageId: null });
      return;
    }
    if (config?.creatorChannelId === channelId) {
      await this.repo.setConfigEnabled(guild.id, false);
      this.configs.set(guild.id, { ...config, enabled: false });
      this.log(
        guild.id,
        brandEmbed(COLORS.warning)
          .setTitle('Create Channel Lobby Deleted')
          .setDescription('Temporary voice channels have been disabled. Run `/setup repair` to enable them again.'),
      );
    }
  }

  // ───────────────────────────── ownership ─────────────────────────────

  private scheduleTransfer(guild: Guild, channelId: string, delayMs: number): void {
    this.timers.schedule(`transfer:${channelId}`, delayMs, async () => {
      await this.autoTransfer(guild, channelId);
    });
  }

  /** Picks a successor deterministically after the owner's grace period expired. */
  async autoTransfer(guild: Guild, channelId: string): Promise<TransferResult> {
    const room = this.rooms.get(channelId);
    const channel = this.voiceChannel(guild, channelId);
    if (!room || !channel) return { ok: false, reason: 'NO_ROOM' };
    if (channel.members.has(room.ownerId)) {
      await this.updateRoom(channelId, { ownerLeftAt: null });
      return { ok: false, reason: 'SAME_OWNER' };
    }
    const candidates = channel.members.filter((m) => !m.user.bot).map((m) => m.id);
    const successor = pickSuccessor(candidates, (userId) => this.joins.joinedAt(channelId, userId));
    if (!successor) {
      const config = await this.getConfig(guild.id);
      this.scheduleDeletion(guild, channelId, (config?.emptyDeleteDelaySec ?? 10) * 1000);
      return { ok: false, reason: 'NOT_IN_ROOM' };
    }
    return this.transferOwnership(guild, channelId, successor, { expectedOwnerId: room.ownerId, actorId: null });
  }

  /**
   * Atomically moves ownership (compare-and-swap on the stored owner), then
   * rebuilds the room permissions so only the new owner holds owner access.
   */
  async transferOwnership(
    guild: Guild,
    channelId: string,
    newOwnerId: string,
    options: { expectedOwnerId: string; actorId: string | null },
  ): Promise<TransferResult> {
    return this.roomLocks.run(`room:${channelId}`, async () => {
      const room = this.rooms.get(channelId);
      const channel = this.voiceChannel(guild, channelId);
      if (!room || !channel) return { ok: false, reason: 'NO_ROOM' } as const;
      if (room.ownerId !== options.expectedOwnerId) return { ok: false, reason: 'OWNER_CHANGED' } as const;
      if (room.ownerId === newOwnerId) return { ok: false, reason: 'SAME_OWNER' } as const;
      if (!channel.members.has(newOwnerId)) return { ok: false, reason: 'NOT_IN_ROOM' } as const;

      const swapped = await this.repo.transferOwnership(channelId, room.ownerId, newOwnerId);
      if (!swapped) {
        const fresh = await this.repo.findRoomByChannel(channelId);
        if (fresh) this.rooms.set(channelId, fresh);
        return { ok: false, reason: 'OWNER_CHANGED' } as const;
      }
      const previousOwnerId = room.ownerId;
      this.rooms.set(channelId, { ...room, ownerId: newOwnerId, ownerLeftAt: null });
      this.timers.cancel(`transfer:${channelId}`);
      // The new owner must not stay blocked in their own room.
      await this.repo.removeRestriction(room.id, newOwnerId);

      try {
        await this.applyPermissions(guild, channelId);
      } catch (error) {
        this.logger.warn({ err: error, channelId }, 'Could not apply permissions after ownership transfer');
      }

      const how = options.actorId ? `transferred by ${userMention(options.actorId)}` : 'transferred automatically because the owner left';
      await channel
        .send({
          embeds: [brandEmbed().setTitle('Ownership Transferred').setDescription(`${userMention(newOwnerId)} now owns this channel.`)],
          allowedMentions: { users: [newOwnerId] },
        })
        .catch(() => undefined);
      this.log(
        guild.id,
        brandEmbed(COLORS.primary)
          .setTitle('Ownership Transfer')
          .setDescription(`${channelMention(channelId)}: ${userMention(previousOwnerId)} → ${userMention(newOwnerId)} (${how}).`),
      );
      return { ok: true, previousOwnerId, newOwnerId } as const;
    });
  }

  // ───────────────────────────── recovery ─────────────────────────────

  /** Rebuilds state for a guild after a restart and cleans up stale records. */
  async recoverGuild(guild: Guild): Promise<{ restored: number; removed: number }> {
    const config = await this.repo.getConfig(guild.id);
    this.configs.set(guild.id, config);
    let restored = 0;
    let removed = 0;

    const rooms = await this.repo.listRooms(guild.id);
    for (const room of rooms) {
      const channel = this.voiceChannel(guild, room.channelId) ?? (await this.fetchVoiceChannel(guild, room.channelId));
      if (!channel) {
        await this.repo.deleteRoom(room.channelId).catch(() => undefined);
        removed++;
        continue;
      }
      this.rooms.set(room.channelId, room);
      restored++;
      for (const member of channel.members.values()) this.joins.join(channel.id, member.id);
      this.reconcileRoomTimers(guild, room, channel, config);
    }

    if (config?.enabled) {
      const creator = this.voiceChannel(guild, config.creatorChannelId) ?? (await this.fetchVoiceChannel(guild, config.creatorChannelId));
      if (!creator) {
        await this.handleChannelDeleted(guild, config.creatorChannelId);
      } else {
        for (const member of creator.members.values()) {
          if (!member.user.bot) void this.createRoomFor(member, config);
        }
        // Refresh an existing panel to the current version; never create one implicitly.
        await this.ensurePanel(guild, config, { create: false });
      }
    }
    return { restored, removed };
  }

  /** Periodic safety net: drops records whose channels vanished and re-arms missing timers. */
  async sweep(guild: Guild): Promise<void> {
    const config = await this.getConfig(guild.id);
    for (const room of [...this.rooms.values()]) {
      if (room.guildId !== guild.id) continue;
      const channel = this.voiceChannel(guild, room.channelId);
      if (!channel) {
        await this.forgetRoom(room.channelId);
        continue;
      }
      this.reconcileRoomTimers(guild, room, channel, config);
    }
  }

  private reconcileRoomTimers(guild: Guild, room: TempVoiceRoom, channel: VoiceBasedChannel, config: TempVoiceConfig | null): void {
    const deleteDelay = (config?.emptyDeleteDelaySec ?? 10) * 1000;
    const grace = (config?.ownerGraceSec ?? 30) * 1000;
    if (this.humanCount(channel) === 0) {
      if (!this.isDeletionScheduled(channel.id)) this.scheduleDeletion(guild, channel.id, deleteDelay);
      return;
    }
    if (!channel.members.has(room.ownerId) && !this.isTransferScheduled(channel.id)) {
      const elapsed = room.ownerLeftAt ? Date.now() - room.ownerLeftAt.getTime() : 0;
      this.scheduleTransfer(guild, channel.id, Math.max(0, grace - elapsed));
    }
  }

  forgetGuild(guildId: string): void {
    for (const room of [...this.rooms.values()]) {
      if (room.guildId !== guildId) continue;
      this.rooms.delete(room.channelId);
      this.joins.clear(room.channelId);
      this.timers.cancel(`delete:${room.channelId}`);
      this.timers.cancel(`transfer:${room.channelId}`);
    }
    this.configs.delete(guildId);
  }

  shutdown(): void {
    this.timers.cancelAll();
  }

  // ───────────────────────────── helpers ─────────────────────────────

  voiceChannel(guild: Guild, channelId: string): VoiceBasedChannel | null {
    const channel = guild.channels.cache.get(channelId);
    return channel?.isVoiceBased() ? channel : null;
  }

  private async fetchVoiceChannel(guild: Guild, channelId: string): Promise<VoiceBasedChannel | null> {
    const channel = await guild.channels.fetch(channelId).catch(() => null);
    return channel?.isVoiceBased() ? channel : null;
  }

  humanCount(channel: VoiceBasedChannel): number {
    return channel.members.filter((member) => !member.user.bot).size;
  }

  describeFailure(error: unknown): string {
    return describeError(error);
  }
}

