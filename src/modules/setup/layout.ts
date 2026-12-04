import { PermissionFlagsBits } from 'discord.js';
import type { OceanRole } from '../../core/permissions/access';
import type { ModuleKey } from '../settings/schema';

/**
 * Ocean's record label server layout. Everything here is a default: names can
 * be overridden per guild (settings.layout) and every created resource is
 * tracked by ID, so later renames never break Ocean.
 */

export type AccessLevel =
  | { type: 'public' }
  | { type: 'readonly' }
  | { type: 'statistics' }
  | { type: 'staff'; roles: OceanRole[] };

export interface LayoutChannel {
  key: string;
  name: string;
  kind: 'text' | 'voice';
  access: AccessLevel;
  topic?: string;
  userLimit?: number;
  module?: ModuleKey;
}

export interface LayoutCategory {
  /** null = channels placed at the top of the server, outside any category. */
  key: string | null;
  name: string;
  access: AccessLevel;
  module?: ModuleKey;
  channels: LayoutChannel[];
}

const PUBLIC: AccessLevel = { type: 'public' };
const READONLY: AccessLevel = { type: 'readonly' };
const STATS: AccessLevel = { type: 'statistics' };
const staff = (...roles: OceanRole[]): AccessLevel => ({ type: 'staff', roles: ['administrator', 'management', ...roles] });
const ALL_STAFF = staff('ar', 'moderator', 'support');

export const LAYOUT: readonly LayoutCategory[] = [
  {
    key: null,
    name: '',
    access: PUBLIC,
    channels: [
      { key: 'channel:rules', name: '📕・rules', kind: 'text', access: READONLY, topic: 'Community rules', module: 'rules' },
      { key: 'channel:welcome', name: '👋・welcome', kind: 'text', access: READONLY, topic: 'Welcome to the community', module: 'welcome' },
    ],
  },
  {
    key: 'category:stats',
    name: '📊 SERVER STATS 📊',
    access: STATS,
    module: 'statistics',
    channels: [
      { key: 'stat:all', name: 'all-members-{count}', kind: 'text', access: STATS },
      { key: 'stat:members', name: 'members-{count}', kind: 'text', access: STATS },
      { key: 'stat:bots', name: 'bots-{count}', kind: 'text', access: STATS },
    ],
  },
  {
    key: 'category:important',
    name: '╭──・🔴 Important',
    access: PUBLIC,
    channels: [
      { key: 'channel:announcements', name: '📣・announcements', kind: 'text', access: READONLY, topic: 'Official announcements', module: 'announcements' },
      { key: 'channel:giveaways', name: '🎁・giveaways', kind: 'text', access: READONLY, topic: 'Community giveaways', module: 'giveaways' },
      { key: 'channel:boosts', name: '🔋・boosts', kind: 'text', access: READONLY, topic: 'Thank you to our boosters', module: 'boosts' },
      { key: 'channel:playlists', name: '🎧・playlists', kind: 'text', access: READONLY, topic: 'Official playlists', module: 'playlists' },
    ],
  },
  {
    key: 'category:support',
    name: '╭──・🎫 Support',
    access: PUBLIC,
    channels: [{ key: 'channel:tickets', name: '🎫・tickets', kind: 'text', access: READONLY, topic: 'Submit your demo', module: 'tickets' }],
  },
  {
    key: 'category:chat',
    name: '╭──・✍️ Chat',
    access: PUBLIC,
    channels: [
      { key: 'channel:general', name: '💬・general', kind: 'text', access: PUBLIC, topic: 'General conversation' },
      { key: 'channel:music-chat', name: '🎵・music-chat', kind: 'text', access: PUBLIC, topic: 'Talk about music' },
      { key: 'channel:media', name: '📷・media', kind: 'text', access: PUBLIC, topic: 'Photos and videos' },
      { key: 'channel:bots', name: '🤖・bots', kind: 'text', access: PUBLIC, topic: 'Bot commands' },
    ],
  },
  {
    key: 'category:works',
    name: '╭──・📈 Your Works',
    access: PUBLIC,
    channels: [
      { key: 'channel:self-promo', name: '👨‍🎨・self-promo', kind: 'text', access: PUBLIC, topic: 'Share your releases' },
      { key: 'channel:artworks', name: '🖼️・artworks', kind: 'text', access: PUBLIC, topic: 'Share your artwork' },
      { key: 'channel:edits', name: '🎨・edits', kind: 'text', access: PUBLIC, topic: 'Share your edits' },
    ],
  },
  {
    key: 'category:voice',
    name: '╭──・🎙️ Voice Channel',
    access: PUBLIC,
    module: 'voice',
    channels: [
      { key: 'voice:channel-99', name: '🔊・Channel', kind: 'voice', access: PUBLIC, userLimit: 99 },
      { key: 'voice:channel-10', name: '🔊・Channel', kind: 'voice', access: PUBLIC, userLimit: 10 },
      { key: 'voice:channel-3', name: '🔊・Channel', kind: 'voice', access: PUBLIC, userLimit: 3 },
      { key: 'voice:channel-2', name: '🔊・Channel', kind: 'voice', access: PUBLIC, userLimit: 2 },
      { key: 'voice:private-1', name: '🔊・Private', kind: 'voice', access: PUBLIC, userLimit: 1 },
      { key: 'voice:private-3', name: '🔊・Private', kind: 'voice', access: PUBLIC, userLimit: 3 },
      { key: 'voice:private-5', name: '🔊・Private', kind: 'voice', access: PUBLIC, userLimit: 5 },
      // ➕・Create Channel is created by the temporary voice system, last in this category.
    ],
  },
  {
    key: 'category:staff',
    name: 'Staff',
    access: ALL_STAFF,
    channels: [
      { key: 'channel:staff-chat', name: 'staff-chat', kind: 'text', access: ALL_STAFF, topic: 'Internal staff conversation' },
      { key: 'channel:demo-review', name: 'demo-review', kind: 'text', access: staff('ar'), topic: 'A&R review queue for demo submissions', module: 'demoReview' },
      { key: 'channel:ticket-logs', name: 'ticket-logs', kind: 'text', access: staff('ar', 'support'), topic: 'Ticket lifecycle records and transcripts', module: 'tickets' },
      { key: 'channel:moderation-logs', name: 'moderation-logs', kind: 'text', access: staff('moderator'), topic: 'Moderation actions and Auto Guard reports' },
      { key: 'channel:server-logs', name: 'server-logs', kind: 'text', access: staff('moderator'), topic: 'Server, channel, role and member activity' },
      { key: 'channel:bot-logs', name: 'bot-logs', kind: 'text', access: staff(), topic: 'Ocean system and configuration events' },
      { key: 'voice:staff', name: '🔊 Staff Voice', kind: 'voice', access: ALL_STAFF },
    ],
  },
];

/** Category used for archived ticket channels (staff only). Created on demand. */
export const ARCHIVE_CATEGORY = { key: 'category:ticket-archive', name: 'Ticket Archive' } as const;

export interface LayoutRole {
  role: OceanRole;
  name: string;
  /** Alternative names recognised when reusing an existing role. */
  aliases: string[];
  permissions: bigint;
  hoist: boolean;
}

/**
 * Least privilege: no Ocean role is ever given the Administrator permission. The
 * Administrator role receives management permissions only; server owners can
 * grant Administrator manually if they want to.
 */
export const LAYOUT_ROLES: readonly LayoutRole[] = [
  {
    role: 'administrator',
    name: 'Administrator',
    aliases: ['admin', 'admins', 'administrators'],
    permissions:
      PermissionFlagsBits.ManageChannels |
      PermissionFlagsBits.ManageRoles |
      PermissionFlagsBits.ManageMessages |
      PermissionFlagsBits.ManageThreads |
      PermissionFlagsBits.KickMembers |
      PermissionFlagsBits.BanMembers |
      PermissionFlagsBits.ModerateMembers |
      PermissionFlagsBits.ViewAuditLog |
      PermissionFlagsBits.MoveMembers |
      PermissionFlagsBits.MuteMembers |
      PermissionFlagsBits.MentionEveryone,
    hoist: true,
  },
  {
    role: 'management',
    name: 'Management',
    aliases: ['manager', 'managers', 'label management'],
    permissions:
      PermissionFlagsBits.ManageMessages |
      PermissionFlagsBits.ManageThreads |
      PermissionFlagsBits.KickMembers |
      PermissionFlagsBits.ModerateMembers |
      PermissionFlagsBits.ViewAuditLog |
      PermissionFlagsBits.MoveMembers |
      PermissionFlagsBits.MentionEveryone,
    hoist: true,
  },
  { role: 'ar', name: 'A&R', aliases: ['a & r', 'ar', 'a&r team', 'artist & repertoire'], permissions: 0n, hoist: true },
  {
    role: 'moderator',
    name: 'Moderator',
    aliases: ['mod', 'mods', 'moderators'],
    permissions:
      PermissionFlagsBits.ManageMessages |
      PermissionFlagsBits.ManageThreads |
      PermissionFlagsBits.KickMembers |
      PermissionFlagsBits.ModerateMembers |
      PermissionFlagsBits.MoveMembers |
      PermissionFlagsBits.MuteMembers,
    hoist: true,
  },
  { role: 'support', name: 'Support', aliases: ['support team', 'helper', 'helpers'], permissions: 0n, hoist: true },
  { role: 'artist', name: 'Artist', aliases: ['artists'], permissions: 0n, hoist: false },
  { role: 'producer', name: 'Producer', aliases: ['producers'], permissions: 0n, hoist: false },
  { role: 'designer', name: 'Designer', aliases: ['designers'], permissions: 0n, hoist: false },
  { role: 'editor', name: 'Editor', aliases: ['editors'], permissions: 0n, hoist: false },
  { role: 'member', name: 'Member', aliases: ['members'], permissions: 0n, hoist: false },
  { role: 'bots', name: 'Bots', aliases: ['bot'], permissions: 0n, hoist: false },
];

export function layoutChannels(): LayoutChannel[] {
  return LAYOUT.flatMap((category) => category.channels);
}

export function layoutName(key: string, fallback: string, overrides: Record<string, string>): string {
  return overrides[key] ?? fallback;
}

/** Fills `{count}` in statistics channel names; text channel names are lower-case without spaces. */
export function statisticsName(template: string, count: number): string {
  return template
    .replace('{count}', String(count))
    .toLowerCase()
    .replace(/\s+/g, '-')
    .slice(0, 100);
}
