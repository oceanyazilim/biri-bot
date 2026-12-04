import { PermissionFlagsBits } from 'discord.js';

/** English names as shown in the Discord client. */
const NAMES: Partial<Record<keyof typeof PermissionFlagsBits, string>> = {
  Administrator: 'Administrator',
  ViewAuditLog: 'View Audit Log',
  ManageGuild: 'Manage Server',
  ManageRoles: 'Manage Roles',
  ManageChannels: 'Manage Channels',
  KickMembers: 'Kick Members',
  BanMembers: 'Ban Members',
  ModerateMembers: 'Timeout Members',
  ManageNicknames: 'Manage Nicknames',
  ChangeNickname: 'Change Nickname',
  ManageWebhooks: 'Manage Webhooks',
  ManageGuildExpressions: 'Manage Expressions',
  CreateGuildExpressions: 'Create Expressions',
  ManageEmojisAndStickers: 'Manage Emojis and Stickers',
  ManageEvents: 'Manage Events',
  CreateEvents: 'Create Events',
  ViewGuildInsights: 'View Server Insights',
  ViewCreatorMonetizationAnalytics: 'View Server Subscription Insights',
  CreateInstantInvite: 'Create Invite',
  ViewChannel: 'View Channels',
  SendMessages: 'Send Messages',
  SendMessagesInThreads: 'Send Messages in Threads',
  CreatePublicThreads: 'Create Public Threads',
  CreatePrivateThreads: 'Create Private Threads',
  ManageThreads: 'Manage Threads',
  SendTTSMessages: 'Send Text-to-Speech Messages',
  ManageMessages: 'Manage Messages',
  PinMessages: 'Pin Messages',
  EmbedLinks: 'Embed Links',
  AttachFiles: 'Attach Files',
  ReadMessageHistory: 'Read Message History',
  MentionEveryone: 'Mention @everyone, @here, and All Roles',
  UseExternalEmojis: 'Use External Emojis',
  UseExternalStickers: 'Use External Stickers',
  AddReactions: 'Add Reactions',
  UseApplicationCommands: 'Use Application Commands',
  UseExternalApps: 'Use External Apps',
  SendVoiceMessages: 'Send Voice Messages',
  SendPolls: 'Create Polls',
  BypassSlowmode: 'Bypass Slowmode',
  Connect: 'Connect',
  Speak: 'Speak',
  Stream: 'Video',
  UseVAD: 'Use Voice Activity',
  PrioritySpeaker: 'Priority Speaker',
  MuteMembers: 'Mute Members',
  DeafenMembers: 'Deafen Members',
  MoveMembers: 'Move Members',
  UseEmbeddedActivities: 'Use Activities',
  UseSoundboard: 'Use Soundboard',
  UseExternalSounds: 'Use External Sounds',
  RequestToSpeak: 'Request to Speak',
  SetVoiceChannelStatus: 'Set Voice Channel Status',
};

const ENTRIES = Object.entries(PermissionFlagsBits) as Array<[keyof typeof PermissionFlagsBits, bigint]>;

/** Human readable English names of every permission set in `bits` (deduplicated aliases). */
export function permissionNames(bits: bigint): string[] {
  const names = new Set<string>();
  for (const [key, flag] of ENTRIES) {
    if ((bits & flag) === flag && flag !== 0n) names.add(NAMES[key] ?? key);
  }
  return [...names];
}

export function toBits(value: unknown): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'string' && /^\d+$/.test(value)) return BigInt(value);
  if (typeof value === 'number' && Number.isInteger(value)) return BigInt(value);
  return 0n;
}

/** "+ Administrator, Manage Roles" / "- Send Messages" lines for a permission change. */
export function permissionDiff(oldValue: unknown, newValue: unknown): { added: string[]; removed: string[] } {
  const before = toBits(oldValue);
  const after = toBits(newValue);
  return { added: permissionNames(after & ~before), removed: permissionNames(before & ~after) };
}
