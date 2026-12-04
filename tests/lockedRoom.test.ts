import { ChannelType, Collection, PermissionFlagsBits, type GuildMember, type Message } from 'discord.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isMediaMessage, MediaCleanupService, normalizeChannelName } from '../src/modules/chat/MediaCleanupService';
import { PULL_COMMAND_NAMES } from '../src/modules/tempVoice/prefixCommands';
import { RoomManager } from '../src/modules/tempVoice/RoomManager';
import { buildHubPanel, buildUserManagement } from '../src/modules/tempVoice/panel';
import { parsePrefixCommand } from '../src/modules/moderation/prefixParser';
import { createSilentLogger } from '../src/utils/logger';
import { SuspectService } from '../src/modules/chat/SuspectService';
import { SUSPECT_COMMANDS } from '../src/modules/moderation/prefixCommands';
import { MemorySuspectRepository } from './fakes/memoryRepositories';
import { asDiscord, type FakeMember } from './fakes/discord';
import { createVoiceHarness } from './fakes/harness';

const gm = (member: FakeMember) => asDiscord<GuildMember>(member);

afterEach(() => {
  vi.useRealTimers();
});

async function lockedRoom() {
  const h = await createVoiceHarness();
  const owner = h.guild.addMember({ name: 'Owner' });
  const room = await h.createRoom(owner);
  const ctx = h.rooms.resolve(gm(owner));
  if (!RoomManager.isContext(ctx)) throw new Error(ctx.message);
  expect((await h.rooms.lock(ctx)).ok).toBe(true);
  const fresh = h.rooms.resolve(gm(owner));
  if (!RoomManager.isContext(fresh)) throw new Error(fresh.message);
  return { ...h, owner, room, ctx: fresh };
}

describe('locked rooms keep out everyone without permission', () => {
  it('sends administrators and the server owner to the creator channel and asks the owner in the room chat', async () => {
    const h = await lockedRoom();
    const admin = h.guild.addMember({ name: 'Administrator', permissions: PermissionFlagsBits.Administrator });
    await h.move(admin, h.room.id);
    expect(admin.voice.channelId).toBe(h.creator.id);
    expect(admin.voice.disconnect).not.toHaveBeenCalled();
    const warning = (h.room.send.mock.calls.at(-1) as unknown[])[0] as { allowedMentions: { users: string[] }; components: Array<{ toJSON(): { components: Array<{ custom_id: string }> } }> };
    expect(warning.allowedMentions.users).toEqual([admin.id, h.owner.id]);
    const warningJson = JSON.stringify(warning);
    expect(warningJson).toContain('This Channel Is Locked');
    expect(warning.components[0]!.toJSON().components.map((c) => (c as unknown as { label: string }).label)).toEqual(['Allow', 'Deny']);
    expect(warning.components[0]!.toJSON().components.map((c) => c.custom_id)).toEqual([
      `ocean:entry:allow:${h.room.id}:${admin.id}`,
      `ocean:entry:deny:${h.room.id}:${admin.id}`,
    ]);

    const crown = h.guild.addMember({ name: 'Crown' });
    h.guild.ownerId = crown.id;
    await h.move(crown, h.room.id);
    expect(crown.voice.channelId).toBe(h.creator.id);
  });

  it('opens a room of their own once they land in the creator channel', async () => {
    const h = await lockedRoom();
    const admin = h.guild.addMember({ name: 'Administrator', permissions: PermissionFlagsBits.Administrator });
    await h.move(admin, h.room.id);
    // Deliver the gateway event for the bot's move into the creator channel.
    await h.service.handleVoiceStateUpdate(
      asDiscord({ channelId: h.room.id, member: admin, guild: h.guild }),
      asDiscord({ channelId: h.creator.id, member: admin, guild: h.guild }),
    );
    expect(h.service.roomsOwnedBy(h.guild.id, admin.id)).toHaveLength(1);
    expect(admin.voice.channelId).not.toBe(h.creator.id);
    expect(admin.voice.channelId).not.toBe(h.room.id);
  });

  it('disconnects instead when the temp voice system is disabled', async () => {
    const h = await lockedRoom();
    h.guild.channels.cache.delete(h.creator.id);
    const admin = h.guild.addMember({ name: 'Administrator', permissions: PermissionFlagsBits.Administrator });
    await h.move(admin, h.room.id);
    expect(admin.voice.channelId).toBeNull();
  });

  it('lets the owner, allowed members and members inside at lock time stay', async () => {
    const h = await createVoiceHarness();
    const owner = h.guild.addMember({ name: 'Owner' });
    const room = await h.createRoom(owner);
    const friend = h.guild.addMember({ name: 'Friend' });
    await h.move(friend, room.id);
    const ctx = h.rooms.resolve(gm(owner));
    if (!RoomManager.isContext(ctx)) throw new Error(ctx.message);
    await h.rooms.lock(ctx);

    // Inside when locked: may leave and come back.
    await h.move(friend, null);
    await h.move(friend, room.id);
    expect(friend.voice.channelId).toBe(room.id);

    const invited = h.guild.addMember({ name: 'Invited', permissions: PermissionFlagsBits.Administrator });
    const locked = h.rooms.resolve(gm(owner));
    if (!RoomManager.isContext(locked)) throw new Error(locked.message);
    expect((await h.rooms.allow(locked, gm(invited))).ok).toBe(true);
    await h.move(invited, room.id);
    expect(invited.voice.channelId).toBe(room.id);

    await h.move(owner, null);
    await h.move(owner, room.id);
    expect(owner.voice.channelId).toBe(room.id);
  });

  it('does nothing while the room is unlocked', async () => {
    const h = await createVoiceHarness();
    const owner = h.guild.addMember({ name: 'Owner' });
    const room = await h.createRoom(owner);
    const admin = h.guild.addMember({ name: 'Administrator', permissions: PermissionFlagsBits.Administrator });
    await h.move(admin, room.id);
    expect(admin.voice.channelId).toBe(room.id);
  });
});

describe('/voice pull', () => {
  it('pulls a member from another voice channel into the locked room', async () => {
    const h = await lockedRoom();
    const lounge = h.guild.addVoiceChannel('Lobby');
    const guest = h.guild.addMember({ name: 'Guest' });
    await h.move(guest, lounge.id);

    const result = await h.rooms.pull(h.ctx, gm(guest));
    expect(result.ok).toBe(true);
    expect(guest.voice.channelId).toBe(h.room.id);
    // The gateway event for the bot's move must not bounce the member back out.
    const { oldState, newState } = { oldState: { channelId: lounge.id, member: guest, guild: h.guild }, newState: { channelId: h.room.id, member: guest, guild: h.guild } };
    await h.service.handleVoiceStateUpdate(asDiscord(oldState), asDiscord(newState));
    expect(guest.voice.channelId).toBe(h.room.id);
  });

  it('the pass is single-use', async () => {
    const h = await lockedRoom();
    const guest = h.guild.addMember({ name: 'Guest' });
    h.service.grantEntryPass(h.room.id, guest.id);
    await h.move(guest, h.room.id);
    expect(guest.voice.channelId).toBe(h.room.id);
    await h.move(guest, null);
    await h.move(guest, h.room.id);
    expect(guest.voice.channelId).toBe(h.creator.id);
  });

  it('refuses members who are not in voice, blocked members and the admin override', async () => {
    const h = await lockedRoom();
    const idle = h.guild.addMember({ name: 'Idle' });
    expect((await h.rooms.pull(h.ctx, gm(idle))).message).toContain('is not in a voice channel');

    const lounge = h.guild.addVoiceChannel('Lobby');
    const blocked = h.guild.addMember({ name: 'Blocked' });
    await h.move(blocked, lounge.id);
    await h.rooms.block(h.ctx, gm(blocked));
    expect((await h.rooms.pull(h.ctx, gm(blocked))).message).toContain('is blocked from this channel');

    const admin = h.guild.addMember({ name: 'Staff', permissions: PermissionFlagsBits.ManageChannels });
    const viaAdmin = h.rooms.resolve(gm(admin), h.room.id);
    if (!RoomManager.isContext(viaAdmin)) throw new Error(viaAdmin.message);
    const other = h.guild.addMember({ name: 'Other' });
    await h.move(other, lounge.id);
    expect((await h.rooms.pull(viaAdmin, gm(other))).ok).toBe(false);
    expect(RoomManager.isContext(h.rooms.resolveOwned(gm(admin)))).toBe(false);
  });

  it('accepts the .pull prefix command and no longer the old name', () => {
    for (const text of ['.pull <@123456789012345678>', '.PULL 123456789012345678', '.Pull 1']) {
      expect(PULL_COMMAND_NAMES.has(parsePrefixCommand(text, '.')!.name)).toBe(true);
    }
    expect(PULL_COMMAND_NAMES.has(parsePrefixCommand('.sese-cek 1', '.')!.name)).toBe(false);
  });
});

describe('panels', () => {
  it('stay within Discord component limits', () => {
    const hub = buildHubPanel('1');
    expect(hub.components.length).toBeLessThanOrEqual(5);
    for (const row of hub.components) expect(row.components.length).toBeLessThanOrEqual(5);
    expect(buildUserManagement('1').components).toHaveLength(5);
  });
});

describe('chat media cleanup', () => {
  const message = (opts: { content?: string; attachments?: number; image?: boolean; channelName?: string; createdAgoMs?: number; authorId?: string }) => {
    const remove = vi.fn(async () => undefined);
    return {
      content: opts.content ?? '',
      attachments: new Collection(Array.from({ length: opts.attachments ?? 0 }, (_, i) => [String(i), {}])),
      embeds: opts.image ? [{ image: { url: 'x' } }] : [],
      channel: { id: '42', name: opts.channelName ?? '💬・chat' },
      guildId: 'g',
      author: { id: opts.authorId ?? 'user' },
      client: { user: { id: 'bot' } },
      createdTimestamp: Date.now() - (opts.createdAgoMs ?? 0),
      pinned: false,
      id: String(Math.random()),
      delete: remove,
    };
  };

  it('detects images, GIFs, files and links', () => {
    expect(isMediaMessage(asDiscord<Message>(message({ content: 'hello' })))).toBe(false);
    expect(isMediaMessage(asDiscord<Message>(message({ content: 'look https://tenor.com/view/x' })))).toBe(true);
    expect(isMediaMessage(asDiscord<Message>(message({ attachments: 1 })))).toBe(true);
    expect(isMediaMessage(asDiscord<Message>(message({ image: true })))).toBe(true);
    expect(isMediaMessage(asDiscord<Message>(message({ content: 'discord.gg/abc' })))).toBe(true);
  });

  it('matches chat channels by name when no ids are configured', () => {
    const service = new MediaCleanupService({ channelIds: [], delayMs: 60_000, isSuspect: async () => true }, createSilentLogger());
    expect(normalizeChannelName('💬・General-Chat')).toBe('generalchat');
    expect(service.isCleanedChannel({ id: '1', name: '💬・chat' })).toBe(true);
    expect(service.isCleanedChannel({ id: '1', name: 'general' })).toBe(true);
    expect(service.isCleanedChannel({ id: '1', name: '💬・artist-chat' })).toBe(true);
    expect(service.isCleanedChannel({ id: '1', name: 'announcements' })).toBe(false);
    expect(service.isCleanedChannel({ id: '1', name: 'sohbet' })).toBe(false);
    expect(service.isCleanedChannel({ id: '1', name: 'general', type: ChannelType.GuildVoice })).toBe(false);
    expect(service.isCleanedChannel({ id: '1', name: 'general', type: ChannelType.GuildText })).toBe(true);
    const byId = new MediaCleanupService({ channelIds: ['7'], delayMs: 60_000, isSuspect: async () => true }, createSilentLogger());
    expect(byId.isCleanedChannel({ id: '1', name: 'chat' })).toBe(false);
    expect(byId.isCleanedChannel({ id: '7', name: 'x' })).toBe(true);
  });

  it('deletes media one minute after it was posted and leaves text alone', async () => {
    vi.useFakeTimers();
    const service = new MediaCleanupService({ channelIds: [], delayMs: 60_000, isSuspect: async () => true }, createSilentLogger());
    const media = message({ content: 'https://example.com/a.gif' });
    const text = message({ content: 'hi there' });
    const own = message({ attachments: 1, authorId: 'bot' });
    for (const m of [media, text, own]) await service.handleMessage(asDiscord(m));

    await vi.advanceTimersByTimeAsync(59_000);
    expect(media.delete).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(media.delete).toHaveBeenCalledTimes(1);
    expect(text.delete).not.toHaveBeenCalled();
    expect(own.delete).not.toHaveBeenCalled();
  });
  it('only deletes media from users on the suspect list', async () => {
    vi.useFakeTimers();
    const suspects = new SuspectService(new MemorySuspectRepository(), createSilentLogger());
    await suspects.add({ guildId: 'g', userId: 'suspect', userTag: null, moderatorId: 'mod', reason: null });
    const service = new MediaCleanupService(
      { channelIds: [], delayMs: 60_000, isSuspect: (guildId, userId) => suspects.isSuspect(guildId, userId) },
      createSilentLogger(),
    );
    const fromSuspect = message({ attachments: 1, authorId: 'suspect' });
    const fromOther = message({ image: true, authorId: 'everyone' });
    for (const m of [fromSuspect, fromOther]) await service.handleMessage(asDiscord(m));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fromSuspect.delete).toHaveBeenCalledTimes(1);
    expect(fromOther.delete).not.toHaveBeenCalled();

    expect(await suspects.remove('g', 'suspect')).toBe(true);
    const later = message({ attachments: 1, authorId: 'suspect' });
    await service.handleMessage(asDiscord(later));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(later.delete).not.toHaveBeenCalled();
  });

  it('parses the English suspect commands case-insensitively', () => {
    expect(SUSPECT_COMMANDS[parsePrefixCommand('.suspect 123', '.')!.name]).toBe('ADD');
    expect(SUSPECT_COMMANDS[parsePrefixCommand('.SUSPECT 123', '.')!.name]).toBe('ADD');
    expect(SUSPECT_COMMANDS[parsePrefixCommand('.unsuspect 123', '.')!.name]).toBe('REMOVE');
    expect(SUSPECT_COMMANDS[parsePrefixCommand('.suspects', '.')!.name]).toBe('LIST');
    expect(SUSPECT_COMMANDS[parsePrefixCommand('.supheli 123', '.')!.name]).toBeUndefined();
  });
});
