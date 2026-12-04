import type {
  Collection,
  Guild,
  GuildMember,
  GuildTextBasedChannel,
  Message,
  PartialGuildMember,
  PartialMessage,
  ReadonlyCollection,
  Snowflake,
  VoiceState,
} from 'discord.js';
import { COLORS } from '../../config/constants';
import { clip, discordTimestamp, userLabel as who } from '../../utils/format';
import type { Logger } from '../../utils/logger';
import type { LogAvailability, LogSink } from './AuditLogFeed';
import { brandEmbed } from './embeds';

const NEW_ACCOUNT_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Logs activity that has no audit log entry: voice joins/leaves/moves,
 * members joining or leaving, and deleted or edited messages.
 */
export class ActivityLogger {
  constructor(
    private readonly sink: LogSink,
    private readonly logs: LogAvailability,
    private readonly logger: Logger,
  ) {}

  private async ready(guildId: string): Promise<boolean> {
    try {
      return await this.logs.isConfigured(guildId);
    } catch (error) {
      this.logger.warn({ err: error, guildId }, 'Failed to read log configuration');
      return false;
    }
  }

  /**
   * Voice joins, leaves and switches. The temp-room creator channel is treated
   * as invisible: "creator → new room" is logged as a single join.
   */
  async voice(oldState: VoiceState, newState: VoiceState, creatorChannelId: string | null): Promise<void> {
    const member = newState.member ?? oldState.member;
    if (!member || member.user.bot) return;
    const from = oldState.channelId === creatorChannelId ? null : oldState.channelId;
    const to = newState.channelId === creatorChannelId ? null : newState.channelId;
    if (from === to) return;
    if (!(await this.ready(newState.guild.id))) return;

    const base = `**Member:** ${who(member.id, member.user.tag)}`;
    let embed;
    if (!from && to) {
      embed = brandEmbed(COLORS.success).setTitle('Joined Voice Channel').setDescription(`${base}\n**Channel:** <#${to}>`);
    } else if (from && !to) {
      embed = brandEmbed(COLORS.muted).setTitle('Left Voice Channel').setDescription(`${base}\n**Channel:** <#${from}>`);
    } else {
      embed = brandEmbed(COLORS.info).setTitle('Switched Voice Channel').setDescription(`${base}\n**Channel:** <#${from}> → <#${to}>`);
    }
    this.sink.enqueue(newState.guild.id, 'VOICE', embed);
  }

  async memberJoin(member: GuildMember): Promise<void> {
    if (!(await this.ready(member.guild.id))) return;
    const created = member.user.createdAt;
    const isNew = Date.now() - created.getTime() < NEW_ACCOUNT_MS;
    const embed = brandEmbed(member.user.bot ? COLORS.warning : COLORS.success)
      .setTitle(member.user.bot ? 'Bot Joined' : 'Member Joined')
      .setThumbnail(member.user.displayAvatarURL())
      .setDescription(
        `**Member:** ${who(member.id, member.user.tag)}\n` +
          `**Account created:** ${discordTimestamp(created, 'f')} (${discordTimestamp(created, 'R')})\n` +
          `**Member count:** ${member.guild.memberCount}` +
          (isNew && !member.user.bot ? '\n**New account** (less than 7 days old)' : ''),
      );
    this.sink.enqueue(member.guild.id, 'MEMBER', embed);
  }

  async memberLeave(member: GuildMember | PartialGuildMember): Promise<void> {
    if (!(await this.ready(member.guild.id))) return;
    const roles = member.roles?.cache
      ? [...member.roles.cache.values()].filter((role) => role.id !== member.guild.id).map((role) => `<@&${role.id}>`)
      : [];
    const embed = brandEmbed(COLORS.muted)
      .setTitle('Member Left')
      .setDescription(
        `**Member:** ${who(member.id, member.user?.tag)}\n` +
          (member.joinedAt ? `**Joined:** ${discordTimestamp(member.joinedAt, 'f')} (${discordTimestamp(member.joinedAt, 'R')})\n` : '') +
          `**Member count:** ${member.guild.memberCount}`,
      );
    if (roles.length > 0) embed.addFields({ name: `Roles (${roles.length})`, value: clip(roles.join(' ')) });
    embed.setFooter({ text: 'Ocean • Kicks and bans are logged separately' });
    this.sink.enqueue(member.guild.id, 'MEMBER', embed);
  }

  async messageDelete(message: Message | PartialMessage): Promise<void> {
    if (!message.guildId || message.author?.bot || message.webhookId) return;
    if (!(await this.ready(message.guildId))) return;
    const embed = brandEmbed(COLORS.critical)
      .setTitle('Message Deleted')
      .setDescription(
        `**Author:** ${message.author ? who(message.author.id, message.author.tag) : '*Unknown (not cached)*'}\n` +
          `**Channel:** <#${message.channelId}>\n` +
          `**Sent:** ${discordTimestamp(message.createdAt, 'f')}`,
      );
    if (message.partial || message.content === null) {
      embed.addFields({ name: 'Content', value: '*Content unknown: the message was sent before the bot started.*' });
    } else if (message.content) {
      embed.addFields({ name: 'Content', value: clip(message.content) });
    }
    const attachments = message.attachments?.map((file) => file.name) ?? [];
    if (attachments.length > 0) embed.addFields({ name: `Attachments (${attachments.length})`, value: clip(attachments.join(', ')) });
    embed.setFooter({ text: `Ocean • Message ${message.id}` });
    this.sink.enqueue(message.guildId, 'MESSAGE', embed);
  }

  async messageUpdate(oldMessage: Message | PartialMessage, newMessage: Message | PartialMessage): Promise<void> {
    if (!newMessage.guildId || newMessage.author?.bot || newMessage.webhookId) return;
    // Link previews and embed loads also fire updates; only real text edits matter.
    if (oldMessage.content === newMessage.content) return;
    if (!(await this.ready(newMessage.guildId))) return;
    const embed = brandEmbed(COLORS.warning)
      .setTitle('Message Edited')
      .setDescription(
        `**Author:** ${newMessage.author ? who(newMessage.author.id, newMessage.author.tag) : '*Unknown*'}\n` +
          `**Channel:** <#${newMessage.channelId}>\n` +
          `[Jump to message](${newMessage.url})`,
      )
      .addFields(
        { name: 'Before', value: oldMessage.partial || oldMessage.content === null ? '*Not cached*' : clip(oldMessage.content || '*Empty*') },
        { name: 'After', value: clip(newMessage.content || '*Empty*') },
      )
      .setFooter({ text: `Ocean • Message ${newMessage.id}` });
    this.sink.enqueue(newMessage.guildId, 'MESSAGE', embed);
  }

  async messageBulkDelete(
    messages: ReadonlyCollection<Snowflake, Message | PartialMessage> | Collection<Snowflake, Message | PartialMessage>,
    channel: GuildTextBasedChannel,
  ): Promise<void> {
    const guild: Guild = channel.guild;
    if (!(await this.ready(guild.id))) return;
    const authors = new Map<string, number>();
    for (const message of messages.values()) {
      if (message.author) authors.set(message.author.id, (authors.get(message.author.id) ?? 0) + 1);
    }
    const embed = brandEmbed(COLORS.critical)
      .setTitle('Bulk Message Deletion')
      .setDescription(`**Channel:** <#${channel.id}>\n**Messages deleted:** ${messages.size}`);
    if (authors.size > 0) {
      const top = [...authors.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([id, count]) => `<@${id}> — ${count}`);
      embed.addFields({ name: 'Message Authors', value: clip(top.join('\n')) });
    }
    this.sink.enqueue(guild.id, 'MESSAGE', embed);
  }
}
