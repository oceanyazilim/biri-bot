import { PermissionFlagsBits, type GuildMember } from 'discord.js';
import type { ResourceService, SettingsService } from '../../modules/settings/SettingsService';
import type { CommandAudience } from '../../types/command';

export const OCEAN_ROLES = [
  'administrator',
  'management',
  'ar',
  'moderator',
  'support',
  'artist',
  'producer',
  'designer',
  'editor',
  'member',
  'bots',
] as const;
export type OceanRole = (typeof OCEAN_ROLES)[number];

export const roleKey = (role: OceanRole) => `role:${role}`;

/**
 * Server-side authorization for every Ocean feature. Never relies on a button
 * being visible: each interaction re-validates through these checks.
 *
 * Tiers (each includes the ones above it):
 *   admin      – server owner, Administrator permission or the Administrator role
 *   management – Manage Server permission or the Management role
 *   reviewer   – the A&R role (demo submissions)
 *   moderator  – Moderate Members permission or the Moderator role
 */
export class AccessService {
  constructor(
    private readonly resources: ResourceService,
    private readonly settings: SettingsService,
  ) {}

  async roleId(guildId: string, role: OceanRole): Promise<string | null> {
    return this.resources.id(guildId, roleKey(role));
  }

  private async hasRole(member: GuildMember, role: OceanRole): Promise<boolean> {
    const id = await this.roleId(member.guild.id, role);
    return Boolean(id && member.roles.cache.has(id));
  }

  async isAdmin(member: GuildMember): Promise<boolean> {
    if (member.id === member.guild.ownerId) return true;
    if (member.permissions.has(PermissionFlagsBits.Administrator)) return true;
    return this.hasRole(member, 'administrator');
  }

  async isManagement(member: GuildMember): Promise<boolean> {
    if (await this.isAdmin(member)) return true;
    if (member.permissions.has(PermissionFlagsBits.ManageGuild)) return true;
    return this.hasRole(member, 'management');
  }

  /** Management or A&R: may review demos and see every ticket. */
  async isReviewer(member: GuildMember): Promise<boolean> {
    return (await this.isManagement(member)) || (await this.hasRole(member, 'ar'));
  }

  async isModerator(member: GuildMember): Promise<boolean> {
    if (await this.isManagement(member)) return true;
    if (member.permissions.has(PermissionFlagsBits.ModerateMembers)) return true;
    return this.hasRole(member, 'moderator');
  }

  /** Staff allowed into tickets: reviewers, plus Support / Moderators when the server enables it. */
  async isTicketStaff(member: GuildMember): Promise<boolean> {
    if (await this.isReviewer(member)) return true;
    const { tickets } = await this.settings.get(member.guild.id);
    if (tickets.supportAccess && (await this.hasRole(member, 'support'))) return true;
    if (tickets.moderatorAccess && (await this.hasRole(member, 'moderator'))) return true;
    return false;
  }

  async isStaff(member: GuildMember): Promise<boolean> {
    return (await this.isTicketStaff(member)) || (await this.isModerator(member)) || (await this.hasRole(member, 'support'));
  }

  /** Used by /help to show only commands the member can run. */
  async canUse(member: GuildMember, audience: CommandAudience = 'everyone'): Promise<boolean> {
    switch (audience) {
      case 'everyone':
        return true;
      case 'staff':
        return this.isStaff(member);
      case 'moderator':
        return this.isModerator(member);
      case 'admin':
        return this.isManagement(member);
      case 'owner':
        return this.isAdmin(member);
    }
  }
}
