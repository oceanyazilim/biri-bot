import { PermissionFlagsBits } from 'discord.js';
import type { GuardModule, GuardModuleSettings, ProtectionMode, Severity } from '../types/guard';

export const BOT_NAME = 'Ocean';
export const BOT_VERSION = '2.0.0';
export const BOT_TAGLINE = 'Independent Music. Global Community.';

/**
 * Ocean's visual identity is strictly monochrome: every embed uses a white
 * accent by default. The semantic palette below is only applied when the
 * `OCEAN_SEMANTIC_COLORS` environment flag is enabled (see `theme.ts`).
 */
export const BRAND = {
  accent: 0xffffff,
  background: 0x000000,
  secondaryBackground: 0x101010,
} as const;

export const SEMANTIC_PALETTE = {
  success: 0x57f287,
  error: 0xed4245,
  warning: 0xfee75c,
} as const;

/**
 * Colour roles used throughout the code base. The concrete values are resolved
 * through `theme.ts` so the monochrome default can be switched to the semantic
 * palette without touching any module.
 */
export const COLORS: Record<'primary' | 'success' | 'warning' | 'critical' | 'info' | 'muted', number> = {
  primary: BRAND.accent,
  success: BRAND.accent,
  warning: BRAND.accent,
  critical: BRAND.accent,
  info: BRAND.accent,
  muted: BRAND.accent,
};

export function applySemanticColors(enabled: boolean): void {
  COLORS.success = enabled ? SEMANTIC_PALETTE.success : BRAND.accent;
  COLORS.warning = enabled ? SEMANTIC_PALETTE.warning : BRAND.accent;
  COLORS.critical = enabled ? SEMANTIC_PALETTE.error : BRAND.accent;
  for (const severity of Object.keys(SEVERITY_COLORS) as Severity[]) {
    SEVERITY_COLORS[severity] = enabled ? SEMANTIC_SEVERITY_COLORS[severity] : BRAND.accent;
  }
}

const SEMANTIC_SEVERITY_COLORS: Record<Severity, number> = {
  INFO: BRAND.accent,
  LOW: BRAND.accent,
  MEDIUM: SEMANTIC_PALETTE.warning,
  HIGH: 0xf0883e,
  CRITICAL: SEMANTIC_PALETTE.error,
};

export const SEVERITY_COLORS: Record<Severity, number> = {
  INFO: BRAND.accent,
  LOW: BRAND.accent,
  MEDIUM: BRAND.accent,
  HIGH: BRAND.accent,
  CRITICAL: BRAND.accent,
};

export const SEVERITY_LABELS: Record<Severity, string> = {
  INFO: 'Info',
  LOW: 'Low',
  MEDIUM: 'Medium',
  HIGH: 'High',
  CRITICAL: 'Critical',
};

export const MODE_LABELS: Record<ProtectionMode, string> = {
  MONITOR: 'Monitor',
  ALERT: 'Alert',
  ACTIVE: 'Active',
};

export const MODULE_LABELS: Record<GuardModule, string> = {
  CHANNEL_DELETE: 'Channel Deletion',
  CHANNEL_CREATE: 'Channel Creation',
  ROLE_DELETE: 'Role Deletion',
  ROLE_CREATE: 'Role Creation',
  PERMISSION_ESCALATION: 'Permission Escalation',
  MEMBER_BAN: 'Mass Ban',
  MEMBER_KICK: 'Mass Kick',
  WEBHOOK: 'Webhook Abuse',
  BOT_ADD: 'Bot Additions',
  GUILD_UPDATE: 'Server Settings',
};

/** Burst titles used in incident reports. */
export const MODULE_INCIDENT_TITLES: Record<GuardModule, string> = {
  CHANNEL_DELETE: 'Mass Channel Deletion',
  CHANNEL_CREATE: 'Mass Channel Creation',
  ROLE_DELETE: 'Mass Role Deletion',
  ROLE_CREATE: 'Mass Role Creation',
  PERMISSION_ESCALATION: 'Dangerous Permission Change',
  MEMBER_BAN: 'Mass Ban',
  MEMBER_KICK: 'Mass Kick',
  WEBHOOK: 'Suspicious Webhook Activity',
  BOT_ADD: 'Mass Bot Addition',
  GUILD_UPDATE: 'Critical Server Setting Change',
};

type ModuleDefaults = Omit<GuardModuleSettings, 'module'>;

export const GUARD_MODULE_DEFAULTS: Record<GuardModule, ModuleDefaults> = {
  CHANNEL_DELETE: { enabled: true, warnThreshold: 3, threshold: 5, windowSec: 10, severity: 'CRITICAL', autoStrip: true },
  CHANNEL_CREATE: { enabled: true, warnThreshold: 5, threshold: 8, windowSec: 15, severity: 'CRITICAL', autoStrip: true },
  ROLE_DELETE: { enabled: true, warnThreshold: 2, threshold: 3, windowSec: 10, severity: 'CRITICAL', autoStrip: true },
  ROLE_CREATE: { enabled: true, warnThreshold: 5, threshold: 8, windowSec: 15, severity: 'CRITICAL', autoStrip: true },
  // Every dangerous permission change counts; sanctions require an explicit opt-in (autoStrip).
  PERMISSION_ESCALATION: { enabled: true, warnThreshold: 0, threshold: 1, windowSec: 60, severity: 'CRITICAL', autoStrip: false },
  MEMBER_BAN: { enabled: true, warnThreshold: 2, threshold: 3, windowSec: 15, severity: 'CRITICAL', autoStrip: true },
  MEMBER_KICK: { enabled: true, warnThreshold: 3, threshold: 4, windowSec: 15, severity: 'CRITICAL', autoStrip: true },
  WEBHOOK: { enabled: true, warnThreshold: 3, threshold: 5, windowSec: 15, severity: 'CRITICAL', autoStrip: true },
  BOT_ADD: { enabled: true, warnThreshold: 0, threshold: 3, windowSec: 60, severity: 'HIGH', autoStrip: false },
  GUILD_UPDATE: { enabled: true, warnThreshold: 3, threshold: 5, windowSec: 30, severity: 'HIGH', autoStrip: false },
};

/** Permissions treated as dangerous when granted to roles or @everyone. */
export const DANGEROUS_PERMISSIONS: ReadonlyArray<{ flag: bigint; label: string }> = [
  { flag: PermissionFlagsBits.Administrator, label: 'Administrator' },
  { flag: PermissionFlagsBits.ManageGuild, label: 'Manage Server' },
  { flag: PermissionFlagsBits.ManageRoles, label: 'Manage Roles' },
  { flag: PermissionFlagsBits.ManageChannels, label: 'Manage Channels' },
  { flag: PermissionFlagsBits.ManageWebhooks, label: 'Manage Webhooks' },
  { flag: PermissionFlagsBits.BanMembers, label: 'Ban Members' },
  { flag: PermissionFlagsBits.KickMembers, label: 'Kick Members' },
  { flag: PermissionFlagsBits.ModerateMembers, label: 'Timeout Members' },
  { flag: PermissionFlagsBits.ManageGuildExpressions, label: 'Manage Expressions' },
  { flag: PermissionFlagsBits.MentionEveryone, label: 'Mention @everyone' },
];

export const DANGEROUS_PERMISSION_MASK = DANGEROUS_PERMISSIONS.reduce((mask, p) => mask | p.flag, 0n);

/** Permissions on a channel overwrite that are dangerous when granted to @everyone. */
export const DANGEROUS_OVERWRITE_MASK =
  PermissionFlagsBits.ManageChannels |
  PermissionFlagsBits.ManageRoles |
  PermissionFlagsBits.ManageWebhooks |
  PermissionFlagsBits.MentionEveryone;

/** Permissions that make a role "privileged" for snapshot/restore purposes. */
export const PRIVILEGED_ROLE_MASK =
  PermissionFlagsBits.Administrator |
  PermissionFlagsBits.ManageGuild |
  PermissionFlagsBits.ManageRoles |
  PermissionFlagsBits.ManageChannels |
  PermissionFlagsBits.ManageWebhooks |
  PermissionFlagsBits.BanMembers |
  PermissionFlagsBits.KickMembers;

export const LOG_CHANNEL_KINDS = [
  'GENERAL',
  'GUARD',
  'CHANNEL',
  'ROLE',
  'MEMBER',
  'VOICE',
  'MESSAGE',
  'WEBHOOK',
  'SYSTEM',
  'TICKET',
  'MODERATION',
] as const;
export type LogChannelKind = (typeof LOG_CHANNEL_KINDS)[number];
export type LogStructureKind = LogChannelKind | 'CATEGORY';

/** Ocean's log channels live in the staff category of the record label layout. */
export const LOG_CATEGORY_NAME = 'Staff';

/**
 * Several log kinds share one channel: Ocean separates logs into ticket,
 * moderation, server and bot logs. Kinds pointing at the same name reuse the
 * same channel.
 */
export const LOG_CHANNEL_NAMES: Record<LogChannelKind, string> = {
  GENERAL: 'server-logs',
  GUARD: 'moderation-logs',
  CHANNEL: 'server-logs',
  ROLE: 'server-logs',
  MEMBER: 'moderation-logs',
  VOICE: 'server-logs',
  MESSAGE: 'server-logs',
  WEBHOOK: 'server-logs',
  SYSTEM: 'bot-logs',
  TICKET: 'ticket-logs',
  MODERATION: 'moderation-logs',
};

export const LOG_CHANNEL_TOPICS: Record<string, string> = {
  'server-logs': 'Server, channel, role, webhook, voice and message activity',
  'moderation-logs': 'Moderation actions, member events and Auto Guard security reports',
  'bot-logs': 'Ocean system, configuration and recovery events',
  'ticket-logs': 'Ticket lifecycle records and transcripts',
};

/** Names used by Biri, the previous incarnation of the bot. Channels with these names are re-pointed, never deleted. */
export const LEGACY_LOG_CATEGORY_NAMES: readonly string[] = ['🛡️ BİRİ・GÜVENLİK'];
export const LEGACY_LOG_CHANNEL_NAMES: readonly string[] = [
  '📋・biri-genel-log',
  '🚨・biri-guard-log',
  '🗑️・biri-kanal-log',
  '🎭・biri-rol-log',
  '👤・biri-uye-log',
  '🔊・biri-ses-log',
  '💬・biri-mesaj-log',
  '🔗・biri-webhook-log',
  '⚙️・biri-sistem-log',
];

/** Which log channel receives events of a given module. */
export const MODULE_LOG_CHANNEL: Record<GuardModule, LogChannelKind> = {
  CHANNEL_DELETE: 'CHANNEL',
  CHANNEL_CREATE: 'CHANNEL',
  ROLE_DELETE: 'ROLE',
  ROLE_CREATE: 'ROLE',
  PERMISSION_ESCALATION: 'ROLE',
  MEMBER_BAN: 'MEMBER',
  MEMBER_KICK: 'MEMBER',
  WEBHOOK: 'WEBHOOK',
  BOT_ADD: 'MEMBER',
  GUILD_UPDATE: 'GENERAL',
};

export const TEMP_VOICE_CATEGORY_NAME = '╭──・🎙️ Voice Channel';
export const TEMP_VOICE_CREATOR_NAME = '➕・Create Channel';
/** Earlier names; setup reuses (and renames) channels carrying them. */
export const LEGACY_TEMP_VOICE_CATEGORY_NAMES: readonly string[] = ['🔊 BİRİ SES ODALARI'];
export const LEGACY_TEMP_VOICE_CREATOR_NAMES: readonly string[] = ['➕・Oda Oluştur'];
export const TEMP_VOICE_ROOM_PREFIX = '';
export const DEFAULT_ROOM_NAME_TEMPLATE = "{username}'s Channel";

/** Discord allows at most 100 channel names chars; overwrites are limited per channel. */
export const DISCORD_CHANNEL_NAME_MAX = 100;
/** Discord rejects more than 100 permission overwrites on a channel; keep a safety margin. */
export const MAX_ROOM_OVERWRITES = 90;
export const MAX_VOICE_USER_LIMIT = 99;

/** Log channel recovery loop protection: max recreations per kind within the window. */
export const LOG_RECOVERY_MAX = 3;
export const LOG_RECOVERY_WINDOW_MS = 60 * 60 * 1000;

export const STALE_SWEEP_INTERVAL_MS = 10 * 60 * 1000;
export const RETENTION_SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;
