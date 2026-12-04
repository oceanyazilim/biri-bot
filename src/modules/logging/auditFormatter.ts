import { AuditLogEvent, ChannelType, OverwriteType, type EmbedBuilder } from 'discord.js';
import { COLORS, type LogChannelKind } from '../../config/constants';
import { clip, discordTimestamp, formatDuration } from '../../utils/format';
import { GUILD_SETTING_RULES } from '../guard/detectors/guildUpdateDetector';
import type { AuditEntryLike } from '../guard/detectors/types';
import { brandEmbed } from './embeds';
import { permissionDiff, permissionNames, toBits } from './permissionNames';

export interface FeedContext {
  guildId: string;
  channelName(id: string): string | null;
  roleName(id: string): string | null;
}

export interface FeedItem {
  kind: LogChannelKind;
  embed: EmbedBuilder;
}

/** discord.js resolves `target` to a Channel/Role/User/Invite/Webhook object when it can. */
type EntryWithTarget = AuditEntryLike & { target?: unknown };

const CHANNEL_TYPES: Partial<Record<number, string>> = {
  [ChannelType.GuildText]: 'Text',
  [ChannelType.GuildVoice]: 'Voice',
  [ChannelType.GuildCategory]: 'Category',
  [ChannelType.GuildAnnouncement]: 'Announcement',
  [ChannelType.GuildStageVoice]: 'Stage',
  [ChannelType.GuildForum]: 'Forum',
  [ChannelType.GuildMedia]: 'Media',
  [ChannelType.PublicThread]: 'Public thread',
  [ChannelType.PrivateThread]: 'Private thread',
  [ChannelType.AnnouncementThread]: 'Announcement thread',
};

const KEY_LABELS: Record<string, string> = {
  name: 'Name',
  topic: 'Topic',
  nsfw: 'Age-restricted',
  rate_limit_per_user: 'Slowmode',
  bitrate: 'Bitrate',
  user_limit: 'User limit',
  parent_id: 'Category',
  type: 'Type',
  rtc_region: 'Region',
  video_quality_mode: 'Video quality',
  default_auto_archive_duration: 'Default archive duration',
  auto_archive_duration: 'Archive duration',
  archived: 'Archived',
  locked: 'Locked',
  invitable: 'Invitable',
  color: 'Color',
  colors: 'Colors',
  hoist: 'Display separately',
  mentionable: 'Mentionable',
  icon_hash: 'Icon',
  unicode_emoji: 'Emoji',
  nick: 'Nickname',
  communication_disabled_until: 'Timeout',
  mute: 'Server muted',
  deaf: 'Server deafened',
  code: 'Code',
  channel_id: 'Channel',
  max_uses: 'Max uses',
  max_age: 'Expires after',
  temporary: 'Temporary membership',
  avatar_hash: 'Avatar',
  description: 'Description',
  tags: 'Tags',
  available: 'Available',
  flags: 'Flags',
  privacy_level: 'Privacy',
  status: 'Status',
  location: 'Location',
  scheduled_start_time: 'Start',
  scheduled_end_time: 'End',
  entity_type: 'Event type',
  enabled: 'Enabled',
  event_type: 'Trigger event',
  trigger_type: 'Trigger',
  ...Object.fromEntries(Object.entries(GUILD_SETTING_RULES).map(([key, rule]) => [key, rule.label])),
};

/** Keys whose values are channel ids. */
const CHANNEL_KEYS = new Set(['parent_id', 'channel_id', 'afk_channel_id', 'system_channel_id', 'rules_channel_id', 'public_updates_channel_id', 'widget_channel_id', 'safety_alerts_channel_id']);
/** Keys handled separately or too noisy to list. */
const SKIPPED_KEYS = new Set(['permissions', 'allow', 'deny', 'id', 'position', 'permission_overwrites', '$add', '$remove', 'available_tags', 'applied_tags']);

function formatValue(key: string, value: unknown): string {
  if (value === undefined || value === null || value === '') return '—';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (CHANNEL_KEYS.has(key) && typeof value === 'string') return `<#${value}>`;
  if (key === 'type' && typeof value === 'number' && CHANNEL_TYPES[value]) return CHANNEL_TYPES[value]!;
  if (key === 'rate_limit_per_user' && typeof value === 'number') return value === 0 ? 'Off' : formatDuration(value);
  if (key === 'bitrate' && typeof value === 'number') return `${Math.round(value / 1000)} kbps`;
  if (key === 'user_limit' && typeof value === 'number') return value === 0 ? 'Unlimited' : String(value);
  if (key === 'max_age' && typeof value === 'number') return value === 0 ? 'Never' : formatDuration(value);
  if (key === 'max_uses' && typeof value === 'number') return value === 0 ? 'Unlimited' : String(value);
  if (key === 'color' && typeof value === 'number') return value === 0 ? 'Default' : `#${value.toString(16).padStart(6, '0')}`;
  if (key === 'communication_disabled_until' && typeof value === 'string') return discordTimestamp(new Date(value), 'f');
  if (typeof value === 'object') return clip(JSON.stringify(value), 100);
  return `\`${clip(String(value), 100)}\``;
}

function changeLines(entry: AuditEntryLike): string[] {
  return entry.changes
    .filter((change) => !SKIPPED_KEYS.has(change.key))
    .map((change) => {
      const label = KEY_LABELS[change.key] ?? change.key;
      return `• **${label}:** ${formatValue(change.key, change.old)} → ${formatValue(change.key, change.new)}`;
    });
}

function change(entry: AuditEntryLike, key: string) {
  return entry.changes.find((c) => c.key === key);
}

function stringOf(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function targetName(entry: EntryWithTarget): string | null {
  const target = entry.target as { name?: unknown; tag?: unknown; username?: unknown; code?: unknown } | null | undefined;
  return (
    stringOf(target?.tag) ??
    stringOf(target?.username) ??
    stringOf(target?.name) ??
    stringOf(target?.code) ??
    stringOf(change(entry, 'name')?.new) ??
    stringOf(change(entry, 'name')?.old)
  );
}

const user = (id: string | null) => (id ? `<@${id}> (\`${id}\`)` : '*Unknown*');

interface Spec {
  kind: LogChannelKind;
  title: string;
  color: number;
}

const SPECS: Partial<Record<AuditLogEvent, Spec>> = {
  [AuditLogEvent.GuildUpdate]: { kind: 'GENERAL', title: 'Server Settings Updated', color: COLORS.warning },
  [AuditLogEvent.ChannelCreate]: { kind: 'CHANNEL', title: 'Channel Created', color: COLORS.success },
  [AuditLogEvent.ChannelUpdate]: { kind: 'CHANNEL', title: 'Channel Updated', color: COLORS.warning },
  [AuditLogEvent.ChannelDelete]: { kind: 'CHANNEL', title: 'Channel Deleted', color: COLORS.critical },
  [AuditLogEvent.ChannelOverwriteCreate]: { kind: 'CHANNEL', title: 'Channel Permission Added', color: COLORS.info },
  [AuditLogEvent.ChannelOverwriteUpdate]: { kind: 'CHANNEL', title: 'Channel Permission Updated', color: COLORS.warning },
  [AuditLogEvent.ChannelOverwriteDelete]: { kind: 'CHANNEL', title: 'Channel Permission Removed', color: COLORS.muted },
  [AuditLogEvent.ThreadCreate]: { kind: 'CHANNEL', title: 'Thread Created', color: COLORS.success },
  [AuditLogEvent.ThreadUpdate]: { kind: 'CHANNEL', title: 'Thread Updated', color: COLORS.warning },
  [AuditLogEvent.ThreadDelete]: { kind: 'CHANNEL', title: 'Thread Deleted', color: COLORS.critical },
  [AuditLogEvent.RoleCreate]: { kind: 'ROLE', title: 'Role Created', color: COLORS.success },
  [AuditLogEvent.RoleUpdate]: { kind: 'ROLE', title: 'Role Updated', color: COLORS.warning },
  [AuditLogEvent.RoleDelete]: { kind: 'ROLE', title: 'Role Deleted', color: COLORS.critical },
  [AuditLogEvent.MemberRoleUpdate]: { kind: 'ROLE', title: 'Member Roles Updated', color: COLORS.primary },
  [AuditLogEvent.MemberUpdate]: { kind: 'MEMBER', title: 'Member Updated', color: COLORS.warning },
  [AuditLogEvent.MemberKick]: { kind: 'MEMBER', title: 'Member Kicked', color: COLORS.warning },
  [AuditLogEvent.MemberBanAdd]: { kind: 'MEMBER', title: 'Member Banned', color: COLORS.critical },
  [AuditLogEvent.MemberBanRemove]: { kind: 'MEMBER', title: 'Member Unbanned', color: COLORS.success },
  [AuditLogEvent.MemberPrune]: { kind: 'MEMBER', title: 'Member Prune', color: COLORS.critical },
  [AuditLogEvent.BotAdd]: { kind: 'MEMBER', title: 'Bot Added', color: COLORS.warning },
  [AuditLogEvent.MemberMove]: { kind: 'VOICE', title: 'Members Moved', color: COLORS.info },
  [AuditLogEvent.MemberDisconnect]: { kind: 'VOICE', title: 'Members Disconnected from Voice', color: COLORS.warning },
  [AuditLogEvent.WebhookCreate]: { kind: 'WEBHOOK', title: 'Webhook Created', color: COLORS.success },
  [AuditLogEvent.WebhookUpdate]: { kind: 'WEBHOOK', title: 'Webhook Updated', color: COLORS.warning },
  [AuditLogEvent.WebhookDelete]: { kind: 'WEBHOOK', title: 'Webhook Deleted', color: COLORS.critical },
  [AuditLogEvent.InviteCreate]: { kind: 'GENERAL', title: 'Invite Created', color: COLORS.success },
  [AuditLogEvent.InviteUpdate]: { kind: 'GENERAL', title: 'Invite Updated', color: COLORS.warning },
  [AuditLogEvent.InviteDelete]: { kind: 'GENERAL', title: 'Invite Deleted', color: COLORS.muted },
  [AuditLogEvent.EmojiCreate]: { kind: 'GENERAL', title: 'Emoji Added', color: COLORS.success },
  [AuditLogEvent.EmojiUpdate]: { kind: 'GENERAL', title: 'Emoji Updated', color: COLORS.warning },
  [AuditLogEvent.EmojiDelete]: { kind: 'GENERAL', title: 'Emoji Deleted', color: COLORS.critical },
  [AuditLogEvent.StickerCreate]: { kind: 'GENERAL', title: 'Sticker Added', color: COLORS.success },
  [AuditLogEvent.StickerUpdate]: { kind: 'GENERAL', title: 'Sticker Updated', color: COLORS.warning },
  [AuditLogEvent.StickerDelete]: { kind: 'GENERAL', title: 'Sticker Deleted', color: COLORS.critical },
  [AuditLogEvent.IntegrationCreate]: { kind: 'GENERAL', title: 'Integration Added', color: COLORS.success },
  [AuditLogEvent.IntegrationUpdate]: { kind: 'GENERAL', title: 'Integration Updated', color: COLORS.warning },
  [AuditLogEvent.IntegrationDelete]: { kind: 'GENERAL', title: 'Integration Removed', color: COLORS.critical },
  [AuditLogEvent.GuildScheduledEventCreate]: { kind: 'GENERAL', title: 'Event Created', color: COLORS.success },
  [AuditLogEvent.GuildScheduledEventUpdate]: { kind: 'GENERAL', title: 'Event Updated', color: COLORS.warning },
  [AuditLogEvent.GuildScheduledEventDelete]: { kind: 'GENERAL', title: 'Event Deleted', color: COLORS.critical },
  [AuditLogEvent.StageInstanceCreate]: { kind: 'VOICE', title: 'Stage Started', color: COLORS.success },
  [AuditLogEvent.StageInstanceUpdate]: { kind: 'VOICE', title: 'Stage Updated', color: COLORS.warning },
  [AuditLogEvent.StageInstanceDelete]: { kind: 'VOICE', title: 'Stage Ended', color: COLORS.muted },
  [AuditLogEvent.SoundboardSoundCreate]: { kind: 'GENERAL', title: 'Soundboard Sound Added', color: COLORS.success },
  [AuditLogEvent.SoundboardSoundUpdate]: { kind: 'GENERAL', title: 'Soundboard Sound Updated', color: COLORS.warning },
  [AuditLogEvent.SoundboardSoundDelete]: { kind: 'GENERAL', title: 'Soundboard Sound Deleted', color: COLORS.critical },
  [AuditLogEvent.AutoModerationRuleCreate]: { kind: 'GENERAL', title: 'AutoMod Rule Created', color: COLORS.success },
  [AuditLogEvent.AutoModerationRuleUpdate]: { kind: 'GENERAL', title: 'AutoMod Rule Updated', color: COLORS.warning },
  [AuditLogEvent.AutoModerationRuleDelete]: { kind: 'GENERAL', title: 'AutoMod Rule Deleted', color: COLORS.critical },
  [AuditLogEvent.MessageDelete]: { kind: 'MESSAGE', title: 'Message Deleted by a Moderator', color: COLORS.critical },
  [AuditLogEvent.MessageBulkDelete]: { kind: 'MESSAGE', title: 'Bulk Message Deletion', color: COLORS.critical },
  [AuditLogEvent.MessagePin]: { kind: 'MESSAGE', title: 'Message Pinned', color: COLORS.info },
  [AuditLogEvent.MessageUnpin]: { kind: 'MESSAGE', title: 'Message Unpinned', color: COLORS.muted },
};

/**
 * Turns one audit log entry into a readable English log embed and picks the
 * log channel it belongs to. Returns null for actions Ocean does not log.
 */
export function formatAuditEntry(entry: EntryWithTarget, ctx: FeedContext): FeedItem | null {
  const spec = SPECS[entry.action];
  if (!spec) return null;
  const extra = (entry.extra ?? null) as Record<string, unknown> | null;
  const lines: string[] = [`**Executor:** ${user(entry.executorId)}`];
  const embed = brandEmbed(spec.color).setTitle(spec.title);
  const name = targetName(entry);
  const id = entry.targetId;

  switch (entry.action) {
    case AuditLogEvent.ChannelCreate:
    case AuditLogEvent.ChannelUpdate:
    case AuditLogEvent.ChannelDelete:
    case AuditLogEvent.ThreadCreate:
    case AuditLogEvent.ThreadUpdate:
    case AuditLogEvent.ThreadDelete: {
      const deleted = entry.action === AuditLogEvent.ChannelDelete || entry.action === AuditLogEvent.ThreadDelete;
      const label = name ?? (id ? ctx.channelName(id) : null);
      lines.push(`**Channel:** ${deleted ? '' : id ? `<#${id}> ` : ''}${label ? `\`${label}\`` : ''}${id ? ` (\`${id}\`)` : ''}`);
      const type = change(entry, 'type');
      const typeValue = (type?.new ?? type?.old) as number | undefined;
      if (typeValue !== undefined && CHANNEL_TYPES[typeValue] && entry.action !== AuditLogEvent.ChannelUpdate) lines.push(`**Type:** ${CHANNEL_TYPES[typeValue]}`);
      if (entry.action === AuditLogEvent.ChannelUpdate || entry.action === AuditLogEvent.ThreadUpdate) {
        const changes = changeLines(entry);
        if (changes.length > 0) embed.addFields({ name: 'Changes', value: clip(changes.join('\n')) });
      }
      break;
    }

    case AuditLogEvent.ChannelOverwriteCreate:
    case AuditLogEvent.ChannelOverwriteUpdate:
    case AuditLogEvent.ChannelOverwriteDelete: {
      lines.push(`**Channel:** ${id ? `<#${id}>` : '*Unknown*'}`);
      const subject = extra as { id?: string; type?: unknown; name?: string } | null;
      const typeValue = Number(change(entry, 'type')?.new ?? change(entry, 'type')?.old ?? subject?.type);
      const subjectId = subject?.id ?? stringOf(change(entry, 'id')?.new) ?? stringOf(change(entry, 'id')?.old);
      if (subjectId) {
        const isMember = typeValue === OverwriteType.Member || (subject?.type === 'member');
        lines.push(
          `**Target:** ${subjectId === ctx.guildId ? '@everyone' : isMember ? user(subjectId) : `<@&${subjectId}> \`${ctx.roleName(subjectId) ?? subject?.name ?? subjectId}\``}`,
        );
      }
      const allow = permissionDiff(change(entry, 'allow')?.old, change(entry, 'allow')?.new);
      const deny = permissionDiff(change(entry, 'deny')?.old, change(entry, 'deny')?.new);
      const reset = [...new Set([...allow.removed, ...deny.removed])].filter((p) => !allow.added.includes(p) && !deny.added.includes(p));
      if (allow.added.length) embed.addFields({ name: 'Allowed', value: clip(allow.added.join(', ')) });
      if (deny.added.length) embed.addFields({ name: 'Denied', value: clip(deny.added.join(', ')) });
      if (reset.length && entry.action !== AuditLogEvent.ChannelOverwriteDelete) embed.addFields({ name: 'Reset to Default', value: clip(reset.join(', ')) });
      break;
    }

    case AuditLogEvent.RoleCreate:
    case AuditLogEvent.RoleUpdate:
    case AuditLogEvent.RoleDelete: {
      const label = name ?? (id ? ctx.roleName(id) : null);
      const mention = entry.action !== AuditLogEvent.RoleDelete && id ? `<@&${id}> ` : '';
      lines.push(`**Role:** ${mention}${label ? `\`${label}\`` : ''}${id ? ` (\`${id}\`)` : ''}`);
      const permissions = change(entry, 'permissions');
      if (entry.action === AuditLogEvent.RoleUpdate) {
        const changes = changeLines(entry);
        if (changes.length) embed.addFields({ name: 'Changes', value: clip(changes.join('\n')) });
        if (permissions) {
          const diff = permissionDiff(permissions.old, permissions.new);
          if (diff.added.length) embed.addFields({ name: 'Permissions Added', value: clip(diff.added.join(', ')) });
          if (diff.removed.length) embed.addFields({ name: 'Permissions Removed', value: clip(diff.removed.join(', ')) });
        }
      } else if (permissions) {
        const list = permissionNames(toBits(entry.action === AuditLogEvent.RoleCreate ? permissions.new : permissions.old));
        embed.addFields({ name: entry.action === AuditLogEvent.RoleCreate ? 'Permissions' : 'Permissions Held', value: clip(list.join(', ') || 'None') });
      }
      break;
    }

    case AuditLogEvent.MemberRoleUpdate: {
      lines.push(`**Member:** ${user(id)}`);
      const roleList = (value: unknown) =>
        Array.isArray(value) ? (value as Array<{ id?: string; name?: string }>).map((r) => (r.id ? `<@&${r.id}> \`${r.name ?? ''}\`` : `\`${r.name}\``)) : [];
      const added = roleList(change(entry, '$add')?.new);
      const removed = roleList(change(entry, '$remove')?.new);
      if (added.length) embed.addFields({ name: 'Roles Added', value: clip(added.join('\n')) });
      if (removed.length) embed.addFields({ name: 'Roles Removed', value: clip(removed.join('\n')) });
      break;
    }

    case AuditLogEvent.MemberUpdate: {
      lines.push(`**Member:** ${user(id)}`);
      const timeout = change(entry, 'communication_disabled_until');
      if (timeout) {
        if (timeout.new) {
          embed.setTitle('Member Timeout Applied');
          lines.push(`**Ends:** ${discordTimestamp(new Date(String(timeout.new)), 'f')} (${discordTimestamp(new Date(String(timeout.new)), 'R')})`);
        } else {
          embed.setTitle('Member Timeout Removed').setColor(COLORS.success);
        }
      }
      const others = changeLines({ ...entry, changes: entry.changes.filter((c) => c.key !== 'communication_disabled_until') });
      if (others.length) embed.addFields({ name: 'Changes', value: clip(others.join('\n')) });
      break;
    }

    case AuditLogEvent.MemberKick:
    case AuditLogEvent.MemberBanAdd:
    case AuditLogEvent.MemberBanRemove:
    case AuditLogEvent.BotAdd:
      lines.push(`**${entry.action === AuditLogEvent.BotAdd ? 'Bot' : 'User'}:** ${user(id)}${name ? ` \`${name}\`` : ''}`);
      break;

    case AuditLogEvent.MemberPrune:
      lines.push(`**Members removed:** ${Number(extra?.removed ?? 0)}`, `**Inactivity period:** ${Number(extra?.days ?? 0)} days`);
      break;

    case AuditLogEvent.MemberMove:
    case AuditLogEvent.MemberDisconnect: {
      const channel = extra?.channel as { id?: string } | undefined;
      lines.push(`**Members:** ${Number(extra?.count ?? 1)}`);
      if (channel?.id) lines.push(`**Target channel:** <#${channel.id}>`);
      break;
    }

    case AuditLogEvent.MessageDelete:
    case AuditLogEvent.MessageBulkDelete:
    case AuditLogEvent.MessagePin:
    case AuditLogEvent.MessageUnpin: {
      const channel = (extra?.channel as { id?: string } | undefined)?.id ?? (entry.action === AuditLogEvent.MessageBulkDelete ? id : null);
      if (entry.action !== AuditLogEvent.MessageBulkDelete) lines.push(`**Message author:** ${user(id)}`);
      if (channel) lines.push(`**Channel:** <#${channel}>`);
      if (extra?.count !== undefined) lines.push(`**Messages:** ${Number(extra.count)}`);
      const messageId = stringOf(extra?.messageId);
      if (messageId && channel) lines.push(`[Jump to message](https://discord.com/channels/${ctx.guildId}/${channel}/${messageId})`);
      break;
    }

    case AuditLogEvent.InviteCreate:
    case AuditLogEvent.InviteUpdate:
    case AuditLogEvent.InviteDelete: {
      const code = stringOf(change(entry, 'code')?.new) ?? stringOf(change(entry, 'code')?.old) ?? name;
      if (code) lines.push(`**Invite:** \`discord.gg/${code}\``);
      const details = changeLines({ ...entry, changes: entry.changes.filter((c) => ['channel_id', 'max_uses', 'max_age', 'temporary'].includes(c.key)) });
      if (details.length) embed.addFields({ name: 'Details', value: clip(details.map((line) => line.replace(/— → /, '')).join('\n')) });
      break;
    }

    default: {
      if (name || id) lines.push(`**Target:** ${name ? `\`${name}\`` : ''}${id ? ` (\`${id}\`)` : ''}`);
      const changes = changeLines(entry);
      if (changes.length) embed.addFields({ name: 'Changes', value: clip(changes.join('\n')) });
      const permissions = change(entry, 'permissions');
      if (permissions) {
        const diff = permissionDiff(permissions.old, permissions.new);
        if (diff.added.length) embed.addFields({ name: 'Permissions Added', value: clip(diff.added.join(', ')) });
        if (diff.removed.length) embed.addFields({ name: 'Permissions Removed', value: clip(diff.removed.join(', ')) });
      }
    }
  }

  if (entry.reason) embed.addFields({ name: 'Reason', value: clip(entry.reason, 512) });
  embed.setDescription(lines.join('\n')).setFooter({ text: `Ocean • Audit log entry ${entry.id}` }).setTimestamp(new Date(entry.createdTimestamp));
  return { kind: spec.kind, embed };
}
