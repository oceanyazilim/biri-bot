import { ChannelType, PermissionFlagsBits, type GuildMember, type PartialGuildMember } from 'discord.js';
import { COLORS } from '../../config/constants';
import type { BoostRepository } from '../../database/repositories/oceanTypes';
import type { Logger } from '../../utils/logger';
import { brandEmbed, parseHexColor } from '../logging/embeds';
import type { ResourceService, SettingsService } from '../settings/SettingsService';
import { renderTemplate } from '../welcome/WelcomeService';

/**
 * Boost thank-you messages. A boost is identified by member + boost start time and
 * stored, so repeated member update events (or restarts) never announce it twice.
 */
export class BoostService {
  constructor(
    private readonly repo: BoostRepository,
    private readonly settings: SettingsService,
    private readonly resources: ResourceService,
    private readonly logger: Logger,
  ) {}

  async onMemberUpdate(oldMember: GuildMember | PartialGuildMember, newMember: GuildMember): Promise<void> {
    const since = newMember.premiumSince;
    if (!since) {
      if (oldMember.premiumSince) await this.updateBoosterRole(newMember, false);
      return;
    }
    if (oldMember.premiumSince && oldMember.premiumSince.getTime() === since.getTime()) return;
    const settings = await this.settings.get(newMember.guild.id);
    if (!settings.modules.boosts) return;
    if (!(await this.repo.recordIfNew(newMember.guild.id, newMember.id, since))) return;
    await this.updateBoosterRole(newMember, true);
    await this.announce(newMember);
  }

  async announce(member: GuildMember): Promise<void> {
    const settings = await this.settings.get(member.guild.id);
    const channelId = await this.resources.id(member.guild.id, 'channel:boosts');
    const channel = channelId ? member.guild.channels.cache.get(channelId) : undefined;
    if (channel?.type !== ChannelType.GuildText) return;
    const ctx = {
      serverName: member.guild.name,
      memberMention: `<@${member.id}>`,
      memberName: member.displayName,
      memberCount: member.guild.memberCount,
      rulesChannel: '',
      ticketsChannel: '',
    };
    const embed = brandEmbed(parseHexColor(settings.boosts.color) ?? COLORS.primary)
      .setTitle(renderTemplate(settings.boosts.title, ctx).slice(0, 256))
      .setDescription(renderTemplate(settings.boosts.description, ctx).slice(0, 4096))
      .setThumbnail(member.displayAvatarURL({ size: 256 }));
    await channel
      .send({ content: `<@${member.id}>`, embeds: [embed], allowedMentions: { users: [member.id] } })
      .catch((error: unknown) => this.logger.warn({ err: error, guildId: member.guild.id }, 'Boost message could not be sent'));
  }

  private async updateBoosterRole(member: GuildMember, add: boolean): Promise<void> {
    const roleId = (await this.settings.get(member.guild.id)).boosts.boosterRoleId;
    const me = member.guild.members.me;
    const role = roleId ? member.guild.roles.cache.get(roleId) : undefined;
    if (!role || !me?.permissions.has(PermissionFlagsBits.ManageRoles) || role.position >= me.roles.highest.position) return;
    const action = add ? member.roles.add(role.id, 'Ocean: booster role') : member.roles.remove(role.id, 'Ocean: boost ended');
    await action.catch(() => undefined);
  }
}
