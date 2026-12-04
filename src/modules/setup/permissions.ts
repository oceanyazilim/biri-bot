import { OverwriteType, PermissionFlagsBits, type Guild, type OverwriteResolvable } from 'discord.js';
import type { OceanRole } from '../../core/permissions/access';
import type { AccessLevel } from './layout';

export type RoleIds = Partial<Record<OceanRole, string | null>>;

const NO_POSTING =
  PermissionFlagsBits.SendMessages |
  PermissionFlagsBits.SendMessagesInThreads |
  PermissionFlagsBits.CreatePublicThreads |
  PermissionFlagsBits.CreatePrivateThreads;

/** What Ocean itself needs on every channel it manages. */
export const BOT_CHANNEL_ALLOW =
  PermissionFlagsBits.ViewChannel |
  PermissionFlagsBits.SendMessages |
  PermissionFlagsBits.EmbedLinks |
  PermissionFlagsBits.AttachFiles |
  PermissionFlagsBits.ReadMessageHistory |
  PermissionFlagsBits.ManageMessages |
  PermissionFlagsBits.Connect |
  PermissionFlagsBits.MoveMembers;

const STAFF_ALLOW =
  PermissionFlagsBits.ViewChannel |
  PermissionFlagsBits.SendMessages |
  PermissionFlagsBits.ReadMessageHistory |
  PermissionFlagsBits.EmbedLinks |
  PermissionFlagsBits.AttachFiles |
  PermissionFlagsBits.Connect |
  PermissionFlagsBits.Speak;

export function botId(guild: Guild): string {
  return guild.members.me?.id ?? guild.client.user.id;
}

/**
 * Explicit permission overwrites for each access level.
 * - public:     inherits the server defaults
 * - readonly:   everyone can read, only Administrator/Management can post
 * - statistics: visible to everyone, nobody can post or connect
 * - staff:      invisible to everyone except the listed staff roles
 */
export function buildOverwrites(guild: Guild, access: AccessLevel, roles: RoleIds): OverwriteResolvable[] {
  const everyone = guild.roles.everyone.id;
  const overwrites: OverwriteResolvable[] = [{ id: botId(guild), type: OverwriteType.Member, allow: BOT_CHANNEL_ALLOW }];
  const roleId = (role: OceanRole) => roles[role] ?? null;

  switch (access.type) {
    case 'public':
      break;
    case 'readonly': {
      overwrites.push({ id: everyone, type: OverwriteType.Role, deny: NO_POSTING });
      for (const role of ['administrator', 'management'] as const) {
        const id = roleId(role);
        if (id) overwrites.push({ id, type: OverwriteType.Role, allow: PermissionFlagsBits.SendMessages });
      }
      break;
    }
    case 'statistics':
      overwrites.push({ id: everyone, type: OverwriteType.Role, deny: NO_POSTING | PermissionFlagsBits.AddReactions | PermissionFlagsBits.Connect });
      break;
    case 'staff': {
      overwrites.push({ id: everyone, type: OverwriteType.Role, deny: PermissionFlagsBits.ViewChannel });
      for (const role of new Set(access.roles)) {
        const id = roleId(role);
        if (id) overwrites.push({ id, type: OverwriteType.Role, allow: STAFF_ALLOW });
      }
      break;
    }
  }
  return overwrites;
}
