import { ChannelType, PermissionFlagsBits, type Guild, type GuildMember, type PartialGuildMember } from 'discord.js';
import { COLORS } from '../../config/constants';
import type { AccessService } from '../../core/permissions/access';
import type { Logger } from '../../utils/logger';
import { brandEmbed, parseHexColor } from '../logging/embeds';
import type { ResourceService, SettingsService } from '../settings/SettingsService';

export interface TemplateContext {
  serverName: string;
  memberMention: string;
  memberName: string;
  memberCount: number;
  rulesChannel: string;
  ticketsChannel: string;
}

/** Fills `{server.name}`, `{member.mention}`, `{member.name}`, `{member.count}`, `{rules.channel}`, `{tickets.channel}`. */
export function renderTemplate(template: string, ctx: TemplateContext): string {
  return template
    .replaceAll('{server.name}', ctx.serverName)
    .replaceAll('{member.mention}', ctx.memberMention)
    .replaceAll('{member.name}', ctx.memberName)
    .replaceAll('{member.count}', String(ctx.memberCount))
    .replaceAll('{rules.channel}', ctx.rulesChannel)
    .replaceAll('{tickets.channel}', ctx.ticketsChannel);
}

/**
 * Welcome and leave messages plus automatic roles. Requires the Server Members
 * intent. Welcome DMs are off by default.
 */
export class WelcomeService {
  constructor(
    private readonly settings: SettingsService,
    private readonly resources: ResourceService,
    private readonly access: AccessService,
    private readonly logger: Logger,
  ) {}

  async context(guild: Guild, member: Pick<GuildMember, 'id' | 'displayName'>): Promise<TemplateContext> {
    const rules = await this.resources.id(guild.id, 'channel:rules');
    const tickets = await this.resources.id(guild.id, 'channel:tickets');
    return {
      serverName: guild.name,
      memberMention: `<@${member.id}>`,
      memberName: member.displayName,
      memberCount: guild.memberCount,
      rulesChannel: rules ? `<#${rules}>` : 'the rules channel',
      ticketsChannel: tickets ? `<#${tickets}>` : 'the demo submission channel',
    };
  }

  async buildWelcome(member: GuildMember) {
    const settings = await this.settings.get(member.guild.id);
    const ctx = await this.context(member.guild, member);
    const embed = brandEmbed(parseHexColor(settings.welcome.color) ?? COLORS.primary)
      .setTitle(renderTemplate(settings.welcome.title, ctx).slice(0, 256))
      .setDescription(renderTemplate(settings.welcome.description, ctx).slice(0, 4096));
    if (settings.welcome.showAvatar) embed.setThumbnail(member.displayAvatarURL({ size: 256 }));
    if (settings.welcome.bannerUrl) embed.setImage(settings.welcome.bannerUrl);
    return embed;
  }

  async onJoin(member: GuildMember): Promise<void> {
    const guild = member.guild;
    const settings = await this.settings.get(guild.id);
    if (member.user.bot) {
      await this.assignRole(member, 'bots');
      return;
    }
    if (!settings.modules.welcome) return;
    if (settings.welcome.autoRole) await this.assignRole(member, 'member');

    const channelId = await this.resources.id(guild.id, 'channel:welcome');
    const channel = channelId ? guild.channels.cache.get(channelId) : undefined;
    const embed = await this.buildWelcome(member);
    if (channel?.type === ChannelType.GuildText) {
      await channel
        .send({ content: `<@${member.id}>`, embeds: [embed], allowedMentions: { users: [member.id] } })
        .catch((error: unknown) => this.logger.warn({ err: error, guildId: guild.id }, 'Welcome message could not be sent'));
    }
    if (settings.welcome.dmNewMembers) await member.send({ embeds: [embed] }).catch(() => undefined);
  }

  async onLeave(member: GuildMember | PartialGuildMember): Promise<void> {
    const settings = await this.settings.get(member.guild.id);
    if (!settings.modules.welcome || !settings.welcome.leaveMessages || member.user?.bot) return;
    const channelId = await this.resources.id(member.guild.id, 'channel:welcome');
    const channel = channelId ? member.guild.channels.cache.get(channelId) : undefined;
    if (channel?.type !== ChannelType.GuildText) return;
    const ctx = await this.context(member.guild, { id: member.id, displayName: member.displayName ?? member.user?.username ?? 'A member' });
    await channel
      .send({ embeds: [brandEmbed().setDescription(renderTemplate(settings.welcome.leaveMessage, ctx).slice(0, 4096))], allowedMentions: { parse: [] } })
      .catch(() => undefined);
  }

  private async assignRole(member: GuildMember, role: 'member' | 'bots'): Promise<void> {
    const roleId = await this.access.roleId(member.guild.id, role);
    const me = member.guild.members.me;
    const target = roleId ? member.guild.roles.cache.get(roleId) : undefined;
    if (!target || !me?.permissions.has(PermissionFlagsBits.ManageRoles) || target.position >= me.roles.highest.position) return;
    if (member.roles.cache.has(target.id)) return;
    await member.roles.add(target.id, `Ocean: automatic ${role} role`).catch((error: unknown) => this.logger.debug({ err: error }, 'Auto role failed'));
  }
}
