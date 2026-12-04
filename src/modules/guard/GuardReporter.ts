import type { EmbedBuilder, Guild } from 'discord.js';
import {
  COLORS,
  MODE_LABELS,
  MODULE_INCIDENT_TITLES,
  MODULE_LABELS,
  MODULE_LOG_CHANNEL,
  SEVERITY_COLORS,
  SEVERITY_LABELS,
} from '../../config/constants';
import type { GuardRepository } from '../../database/repositories/types';
import type { GuardModule, GuardSettings, NormalizedSecurityEvent, Severity } from '../../types/guard';
import { severityRank } from '../../types/guard';
import { BoundedTtlMap } from '../../utils/collections';
import { clip, formatDate, formatDateTime, roleMention, userLabel, userMention } from '../../utils/format';
import type { Logger } from '../../utils/logger';
import { brandEmbed } from '../logging/embeds';
import type { LogDispatcher } from '../logging/LogDispatcher';
import type { PolicyDecision } from './policies/ProtectionPolicy';
import type { IncidentOutcome } from './enforcement/IncidentManager';

const EVENT_TYPE_LABELS: Record<string, string> = {
  CHANNEL_DELETE: 'Channel Deleted',
  CHANNEL_CREATE: 'Channel Created',
  EVERYONE_CHANNEL_OVERWRITE_ESCALATED: 'Dangerous Channel Permission for @everyone',
  ROLE_DELETE: 'Role Deleted',
  ROLE_CREATE: 'Role Created',
  ROLE_CREATED_WITH_DANGEROUS_PERMISSIONS: 'Role Created with Dangerous Permissions',
  ROLE_PERMISSIONS_ESCALATED: 'Dangerous Permissions Granted to Role',
  EVERYONE_PERMISSIONS_ESCALATED: 'Dangerous Permissions Granted to @everyone',
  PRIVILEGED_ROLE_GRANTED: 'Privileged Role Granted to Member',
  TRUSTED_ROLE_GRANTED: 'Trusted Role Granted to Member',
  MEMBER_BAN: 'Member Banned',
  MEMBER_KICK: 'Member Kicked',
  MEMBER_PRUNE: 'Member Prune',
  WEBHOOK_CREATE: 'Webhook Created',
  WEBHOOK_UPDATE: 'Webhook Updated',
  WEBHOOK_DELETE: 'Webhook Deleted',
  BOT_ADD: 'Bot Added',
  UNKNOWN_BOT_ADDED: 'Unknown Bot Added',
  TRUSTED_BOT_ADDED: 'Trusted Bot Added',
  GUILD_UPDATE: 'Server Setting Changed',
};

const COUNT_LABELS: Record<GuardModule, string> = {
  CHANNEL_DELETE: 'Channels Deleted',
  CHANNEL_CREATE: 'Channels Created',
  ROLE_DELETE: 'Roles Deleted',
  ROLE_CREATE: 'Roles Created',
  PERMISSION_ESCALATION: 'Dangerous Changes',
  MEMBER_BAN: 'Members Banned',
  MEMBER_KICK: 'Members Kicked',
  WEBHOOK: 'Webhook Actions',
  BOT_ADD: 'Bots Added',
  GUILD_UPDATE: 'Setting Changes',
};

const ACTION_LABELS: Record<string, string> = {
  NONE: 'None',
  LOGGED: 'Logged Only',
  ALERTED: 'Administrators Alerted',
  ROLES_STRIPPED: 'Manageable Roles Removed',
  PARTIAL: 'Some Roles Removed',
  FAILED: 'Role Removal Failed',
  ESCALATED: 'Escalated to Administrators (No Action Possible)',
};

const EXEMPTION_LABELS: Record<string, string> = {
  OWNER: 'Server owner (permanent exemption)',
  TRUSTED_USER: 'Whitelisted user',
  TRUSTED_ROLE: 'Has a whitelisted role',
  TRUSTED_BOT: 'Whitelisted bot',
  TRUST_CHECK_FAILED: 'Whitelist could not be read; enforcement paused as a precaution',
};

export function eventTypeLabel(eventType: string): string {
  return EVENT_TYPE_LABELS[eventType] ?? eventType;
}

export function actionLabel(action: string): string {
  return ACTION_LABELS[action] ?? action;
}

export interface EventReport {
  event: NormalizedSecurityEvent;
  severity: Severity;
  decision: PolicyDecision;
  count: number;
  spanSec: number;
  exemption: string | null;
  settings: GuardSettings;
}

/** Builds Guard embeds and routes them to the right log channels. */
export class GuardReporter {
  private readonly alertCooldown = new BoundedTtlMap<string, true>(10_000, 30_000);

  constructor(
    private readonly dispatcher: LogDispatcher,
    private readonly repo: GuardRepository,
    private readonly logger: Logger,
  ) {}

  private targetText(event: NormalizedSecurityEvent): string {
    const name = event.targetName ? `**${clip(event.targetName, 80)}**` : null;
    switch (event.targetType) {
      case 'USER':
        return event.targetId ? userLabel(event.targetId, event.targetName) : '*Unknown*';
      case 'ROLE':
        return [name, event.targetId ? `\`${event.targetId}\`` : null].filter(Boolean).join(' ') || '*Unknown*';
      case 'GUILD':
        return 'Server';
      default:
        return [name, event.targetId ? `\`${event.targetId}\`` : null].filter(Boolean).join(' ') || '*Unknown*';
    }
  }

  /** Where Guard learned about the event: the audit log, an Ocean command, or only the gateway. */
  private sourceText(event: NormalizedSecurityEvent): string {
    if (event.auditEntryId) return `Audit log entry \`${event.auditEntryId}\``;
    const command = event.details.viaCommand;
    if (typeof command === 'string') return `Ocean command \`${command}\``;
    return 'Gateway event';
  }

  private executorText(event: NormalizedSecurityEvent): string {
    if (!event.executorId) return '*Unverified*';
    return `${userMention(event.executorId)} (\`${event.executorId}\`)${event.executorVerified ? '' : ' (unverified)'}`;
  }

  eventEmbed(report: EventReport): EmbedBuilder {
    const { event, severity, decision } = report;
    const embed = brandEmbed(SEVERITY_COLORS[severity])
      .setTitle(eventTypeLabel(event.eventType))
      .addFields(
        { name: 'Executor', value: this.executorText(event), inline: true },
        { name: 'Target', value: this.targetText(event), inline: true },
        { name: 'Severity', value: SEVERITY_LABELS[severity], inline: true },
      );
    if (event.executorVerified && report.count > 1) {
      embed.addFields({
        name: COUNT_LABELS[event.module],
        value: `${report.count} (${report.settings.modules[event.module].windowSec} s window)`,
        inline: true,
      });
    }
    const permissions = event.details.permissions;
    if (Array.isArray(permissions) && permissions.length > 0) {
      embed.addFields({ name: 'Permissions Granted', value: clip(permissions.join(', ')), inline: false });
    }
    const changes = event.details.changes;
    if (Array.isArray(changes) && changes.length > 0) {
      const lines = (changes as Array<{ label: string; old: unknown; new: unknown }>).map(
        (change) => `• **${change.label}**: \`${String(change.old ?? '—')}\` → \`${String(change.new ?? '—')}\``,
      );
      embed.addFields({ name: 'Changes', value: clip(lines.join('\n')), inline: false });
    }
    if (report.exemption) embed.addFields({ name: 'Exemption', value: EXEMPTION_LABELS[report.exemption] ?? report.exemption, inline: true });
    if (!event.executorVerified) {
      embed.addFields({
        name: 'Verification',
        value: 'The responsible user could not be reliably identified from the audit log. **No automatic action was taken.**',
      });
    }
    const reason = event.details.reason;
    if (typeof reason === 'string' && reason.length > 0) embed.addFields({ name: 'Reason', value: clip(reason, 512) });
    embed.addFields({ name: 'Source', value: `${this.sourceText(event)} • ${formatDateTime(event.occurredAt)}` });
    if (decision.reason === 'AUTO_STRIP_DISABLED') {
      embed.setDescription('Threshold exceeded, but automatic role removal is disabled for this module.');
    }
    return embed;
  }

  /** Routine event log + (rate-limited) guard alert for high-risk events. */
  reportEvent(guild: Guild, report: EventReport): void {
    const embed = this.eventEmbed(report);
    // Audit-attributed actions are already written to their log channel by the
    // audit feed; only events without an audit entry are logged here.
    if (report.event.attribution === 'NONE') this.dispatcher.enqueue(guild.id, MODULE_LOG_CHANNEL[report.event.module], embed);
    if (!report.decision.notify || report.decision.openIncident) return;
    const key = `${guild.id}:${report.event.executorId ?? 'unknown'}:${report.event.module}`;
    if (this.alertCooldown.has(key)) return;
    this.alertCooldown.set(key, true);
    this.dispatcher.enqueue(guild.id, 'GUARD', this.eventEmbed(report));
  }

  incidentEmbed(outcome: IncidentOutcome, report: EventReport): EmbedBuilder {
    const success = outcome.action === 'ROLES_STRIPPED';
    const statusText =
      outcome.action === 'ROLES_STRIPPED'
        ? 'Protection Successful'
        : outcome.action === 'PARTIAL'
          ? 'Partially Successful'
          : outcome.action === 'FAILED' || outcome.action === 'ESCALATED'
            ? 'Action Failed: Manual Intervention Required'
            : outcome.action === 'ALERTED'
              ? 'Alert Mode: No Action Taken'
              : 'Monitor Mode: Logged Only';

    const embed = brandEmbed(success ? COLORS.critical : SEVERITY_COLORS[report.severity])
      .setTitle('Ocean Auto Guard: Suspicious Activity Detected')
      .addFields(
        { name: 'Activity', value: MODULE_INCIDENT_TITLES[report.event.module], inline: true },
        { name: 'Executor', value: this.executorText(report.event), inline: true },
        { name: COUNT_LABELS[report.event.module], value: String(report.count), inline: true },
        { name: 'Duration', value: `${Math.max(1, report.spanSec)} seconds`, inline: true },
        { name: 'Severity', value: SEVERITY_LABELS[report.severity], inline: true },
        { name: 'Protection Mode', value: MODE_LABELS[report.settings.mode], inline: true },
        { name: 'Action Taken', value: actionLabel(outcome.action), inline: true },
        { name: 'Date', value: formatDate(report.event.occurredAt), inline: true },
        { name: 'Status', value: statusText, inline: true },
      );

    if (outcome.removedRoles.length > 0) {
      embed.addFields({ name: `Removed Roles (${outcome.removedRoles.length})`, value: clip(outcome.removedRoles.map((r) => `${roleMention(r.roleId)} \`${r.roleName}\``).join('\n')) });
    }
    if (outcome.failedRoles.length > 0) {
      embed.addFields({
        name: `Roles Not Removed (${outcome.failedRoles.length})`,
        value: clip(outcome.failedRoles.map((r) => `${roleMention(r.roleId)} — ${r.reason}`).join('\n')),
      });
    }
    if (outcome.reason) embed.addFields({ name: 'Details', value: clip(outcome.reason) });
    if (outcome.persistenceFailed && outcome.snapshotRoleIds.length > 0) {
      embed.addFields({
        name: 'Database Backup',
        value: clip(`The incident could not be saved to the database. Removed role IDs:\n${outcome.snapshotRoleIds.join(', ')}`),
      });
    }
    embed.addFields({
      name: 'Incident ID',
      value: `${outcome.incidentId ? `\`${outcome.incidentId}\`` : '—'} • ${this.sourceText(report.event)}`,
    });
    if (outcome.action === 'ROLES_STRIPPED' || outcome.action === 'PARTIAL') {
      embed.setFooter({ text: `Ocean • To restore roles: /guard restore` });
    }
    return embed;
  }

  /** Critical incident report: sent immediately, mentions configured responders, optionally DMs the owner. */
  async reportIncident(guild: Guild, outcome: IncidentOutcome, report: EventReport): Promise<void> {
    const embed = this.incidentEmbed(outcome, report);
    const mentionRoles = report.settings.notifyRoleIds;
    const mentionOwner = report.settings.notifyOwner && report.decision.notify;
    const content = report.decision.notify
      ? [mentionOwner ? userMention(guild.ownerId) : null, ...mentionRoles.map(roleMention)].filter(Boolean).join(' ') || undefined
      : undefined;

    const delivered = await this.dispatcher.sendNow(guild.id, 'GUARD', [embed], {
      content,
      allowedMentions: { users: mentionOwner ? [guild.ownerId] : [], roles: mentionRoles },
    });

    if (report.settings.notifyOwner && report.decision.notify && severityRank(report.severity) >= severityRank('CRITICAL')) {
      try {
        const owner = await guild.fetchOwner();
        await owner.send({ content: `A critical security incident was detected in **${guild.name}**.`, embeds: [embed] });
      } catch (error) {
        this.logger.debug({ err: error, guildId: guild.id }, 'Could not DM the server owner');
      }
    }
    if (!delivered) this.logger.warn({ guildId: guild.id, incidentId: outcome.incidentId }, 'Incident report could not be delivered to Discord; stored in the database');
  }

  /** Records a sensitive Guard configuration change both in the database and the system log. */
  async recordConfigChange(guild: Guild, actorId: string, summary: string, details: Record<string, unknown> = {}): Promise<void> {
    await this.repo
      .recordEvent({
        guildId: guild.id,
        module: 'CONFIG',
        eventType: 'GUARD_CONFIG_CHANGED',
        auditEntryId: null,
        executorId: actorId,
        executorVerified: true,
        targetId: guild.id,
        targetType: 'GUILD',
        targetName: null,
        details: JSON.stringify({ summary, ...details }),
        severity: 'MEDIUM',
        actionTaken: 'LOGGED',
        actionSucceeded: null,
        occurredAt: new Date(),
      })
      .catch((error: unknown) => this.logger.error({ err: error, guildId: guild.id }, 'Failed to record configuration change'));
    this.dispatcher.enqueue(
      guild.id,
      'SYSTEM',
      brandEmbed(COLORS.warning).setTitle('Auto Guard Configuration Changed').setDescription(`${userMention(actorId)}: ${summary}`),
    );
  }

  moduleLabel(module: GuardModule): string {
    return MODULE_LABELS[module];
  }
}
