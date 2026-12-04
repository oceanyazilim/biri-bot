import { PermissionFlagsBits, type Guild, type GuildMember, type Message } from 'discord.js';
import { COLORS } from '../../config/constants';
import type { AccessService } from '../../core/permissions/access';
import type { GuardRepository } from '../../database/repositories/types';
import { BoundedTtlMap } from '../../utils/collections';
import { clip, userLabel } from '../../utils/format';
import type { Logger } from '../../utils/logger';
import type { TrustService } from '../guard/TrustService';
import { brandEmbed } from '../logging/embeds';
import type { LogDispatcher } from '../logging/LogDispatcher';
import type { SettingsService } from '../settings/SettingsService';
import type { AutomodAction, GuildSettingsData } from '../settings/schema';

export type AutomodRule = 'MASS_MENTION' | 'MESSAGE_SPAM' | 'DUPLICATE_MESSAGES' | 'INVITE_LINK' | 'MALICIOUS_LINK' | 'JOIN_RAID';

export const AUTOMOD_RULE_LABELS: Record<AutomodRule, string> = {
  MASS_MENTION: 'Mass mentions',
  MESSAGE_SPAM: 'Message spam',
  DUPLICATE_MESSAGES: 'Repeated messages',
  INVITE_LINK: 'Server invite link',
  MALICIOUS_LINK: 'Suspicious link',
  JOIN_RAID: 'Join raid',
};

const INVITE_PATTERN = /(?:discord(?:app)?\.com\/invite|discord\.gg|dsc\.gg)\/[a-z0-9-]+/i;
const OFFICIAL_DOMAINS = [
  'discord.com',
  'discord.gg',
  'discordapp.com',
  'discordapp.net',
  'discord.media',
  'discordstatus.com',
  'steampowered.com',
  'steamcommunity.com',
];
const LOOKALIKE_KEYWORDS = ['discord', 'steam', 'nitro'];

function hostMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

/**
 * Flags hosts imitating Discord/Steam (classic credential phishing), punycode
 * hosts and server-configured blocked domains. Deliberately conservative: it
 * only ever leads to reversible actions.
 */
export function findSuspiciousLink(content: string, blockedDomains: readonly string[]): string | null {
  for (const match of content.matchAll(/https?:\/\/([^\s/<>"'`]+)/gi)) {
    const host = (match[1] ?? '').toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
    if (!host) continue;
    if (blockedDomains.some((domain) => hostMatches(host, domain.toLowerCase()))) return host;
    if (OFFICIAL_DOMAINS.some((domain) => hostMatches(host, domain))) continue;
    if (host.split('.').some((label) => label.startsWith('xn--'))) return host;
    if (LOOKALIKE_KEYWORDS.some((keyword) => host.includes(keyword))) return host;
  }
  return null;
}

export function countMentions(message: Pick<Message, 'mentions'>): number {
  return message.mentions.users.size + message.mentions.roles.size + (message.mentions.everyone ? 5 : 0);
}

/** Sliding-window counters for spam, duplicates and joins. Memory is bounded. */
export class RateTracker {
  private readonly windows = new BoundedTtlMap<string, number[]>(20_000, 10 * 60 * 1000);

  hit(key: string, windowMs: number, now = Date.now()): number {
    const recent = (this.windows.get(key) ?? []).filter((at) => now - at < windowMs);
    recent.push(now);
    this.windows.set(key, recent);
    return recent.length;
  }

  reset(key: string): void {
    this.windows.delete(key);
  }
}

export interface AutomodVerdict {
  rule: AutomodRule;
  evidence: string;
}

/**
 * Auto Guard message protection. The default action is logging only; DELETE and
 * TIMEOUT are opt-in and reversible. Permanent punishments are never applied.
 * Bots, webhooks, staff, trusted roles and whitelisted users are ignored, which
 * also prevents moderation loops with other authorised bots.
 */
export class AutoModService {
  private readonly rates = new RateTracker();
  private readonly raidAlerts = new BoundedTtlMap<string, true>(5_000, 60_000);
  private readonly lastContent = new BoundedTtlMap<string, string>(20_000, 10 * 60 * 1000);

  constructor(
    private readonly settings: SettingsService,
    private readonly access: AccessService,
    private readonly trust: TrustService,
    private readonly guardRepo: GuardRepository,
    private readonly dispatcher: LogDispatcher,
    private readonly logger: Logger,
  ) {}

  /** Pure evaluation of one message against the configured thresholds. */
  evaluate(message: Pick<Message, 'content' | 'mentions' | 'author' | 'guildId'>, config: GuildSettingsData['automod'], now = Date.now()): AutomodVerdict | null {
    const key = `${message.guildId}:${message.author.id}`;
    const mentions = countMentions(message);
    if (config.mentionLimit > 0 && mentions >= config.mentionLimit) return { rule: 'MASS_MENTION', evidence: `${mentions} mentions in one message` };
    if (config.blockInvites && INVITE_PATTERN.test(message.content)) return { rule: 'INVITE_LINK', evidence: clip(message.content.match(INVITE_PATTERN)?.[0] ?? '', 200) };
    if (config.blockMaliciousLinks) {
      const host = findSuspiciousLink(message.content, config.blockedDomains);
      if (host) return { rule: 'MALICIOUS_LINK', evidence: host };
    }
    if (config.spamMessages > 0) {
      const count = this.rates.hit(`spam:${key}`, config.spamWindowSec * 1000, now);
      if (count >= config.spamMessages) {
        this.rates.reset(`spam:${key}`);
        return { rule: 'MESSAGE_SPAM', evidence: `${count} messages in ${config.spamWindowSec}s` };
      }
    }
    const normalized = message.content.trim().toLowerCase();
    if (config.duplicateLimit > 0 && normalized.length >= 3) {
      const previous = this.lastContent.get(key);
      if (previous !== normalized) this.rates.reset(`dup:${key}`);
      this.lastContent.set(key, normalized);
      const count = this.rates.hit(`dup:${key}`, config.duplicateWindowSec * 1000, now);
      if (count >= config.duplicateLimit) {
        this.rates.reset(`dup:${key}`);
        return { rule: 'DUPLICATE_MESSAGES', evidence: `Same message ${count} times: "${clip(message.content, 120)}"` };
      }
    }
    return null;
  }

  private async exempt(member: GuildMember, config: GuildSettingsData['automod']): Promise<boolean> {
    if (member.id === member.guild.ownerId || member.permissions.has(PermissionFlagsBits.Administrator) || member.permissions.has(PermissionFlagsBits.ManageMessages)) return true;
    if (config.trustedRoleIds.some((id) => member.roles.cache.has(id))) return true;
    if (await this.access.isStaff(member)) return true;
    return (await this.trust.exemptionFor(member.guild, member.id)) !== null;
  }

  async handleMessage(message: Message<true>): Promise<void> {
    if (message.author.bot || message.webhookId || message.system) return;
    const settings = await this.settings.get(message.guildId);
    const config = settings.automod;
    if (!settings.modules.guard || !config.enabled) return;
    const member = message.member ?? (await message.guild.members.fetch(message.author.id).catch(() => null));
    if (!member || (await this.exempt(member, config))) return;
    const verdict = this.evaluate(message, config);
    if (!verdict) return;
    const action = await this.enforce(message, member, config.action, config.timeoutSec, verdict);
    await this.record(message.guild, member.id, member.user.tag, verdict, action, message.channelId);
  }

  private async enforce(message: Message<true>, member: GuildMember, action: AutomodAction, timeoutSec: number, verdict: AutomodVerdict): Promise<string> {
    if (action === 'LOG') return 'LOGGED';
    const deleted = await message.delete().then(
      () => true,
      () => false,
    );
    if (action === 'DELETE') return deleted ? 'MESSAGE_DELETED' : 'DELETE_FAILED';
    if (!member.moderatable) return deleted ? 'MESSAGE_DELETED' : 'FAILED';
    const timedOut = await member.timeout(timeoutSec * 1000, `Ocean Auto Guard: ${AUTOMOD_RULE_LABELS[verdict.rule]}`).then(
      () => true,
      () => false,
    );
    return timedOut ? 'TIMED_OUT' : deleted ? 'MESSAGE_DELETED' : 'FAILED';
  }

  /** Join raid detection: logs an alert once per window; no automatic punishment. */
  async handleJoin(member: GuildMember): Promise<void> {
    const settings = await this.settings.get(member.guild.id);
    const config = settings.automod;
    if (!settings.modules.guard || !config.enabled || config.raidJoins <= 0) return;
    const count = this.rates.hit(`join:${member.guild.id}`, config.raidWindowSec * 1000);
    if (count < config.raidJoins || this.raidAlerts.has(member.guild.id)) return;
    this.raidAlerts.set(member.guild.id, true, config.raidWindowSec * 1000);
    await this.record(member.guild, null, null, { rule: 'JOIN_RAID', evidence: `${count} members joined within ${config.raidWindowSec}s` }, 'ALERTED', null);
  }

  private async record(guild: Guild, userId: string | null, tag: string | null, verdict: AutomodVerdict, action: string, channelId: string | null): Promise<void> {
    await this.guardRepo
      .recordEvent({
        guildId: guild.id,
        module: 'AUTOMOD',
        eventType: verdict.rule,
        auditEntryId: null,
        executorId: userId,
        executorVerified: Boolean(userId),
        targetId: channelId,
        targetType: channelId ? 'CHANNEL' : 'GUILD',
        targetName: null,
        details: JSON.stringify({ evidence: verdict.evidence }),
        severity: verdict.rule === 'JOIN_RAID' || verdict.rule === 'MALICIOUS_LINK' ? 'HIGH' : 'MEDIUM',
        actionTaken: action,
        actionSucceeded: !action.includes('FAILED'),
        occurredAt: new Date(),
      })
      .catch((error: unknown) => this.logger.warn({ err: error, guildId: guild.id }, 'Auto Guard event could not be stored'));
    const lines = [
      userId ? `**Member:** ${userLabel(userId, tag)}` : null,
      channelId ? `**Channel:** <#${channelId}>` : null,
      `**Evidence:** ${clip(verdict.evidence, 500)}`,
      `**Action:** ${action.replace(/_/g, ' ').toLowerCase()}`,
    ].filter(Boolean);
    this.dispatcher.enqueue(
      guild.id,
      'GUARD',
      brandEmbed(COLORS.warning, 'Auto Guard').setTitle(`Auto Guard: ${AUTOMOD_RULE_LABELS[verdict.rule]}`).setDescription(lines.join('\n')),
    );
  }
}
