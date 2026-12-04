import { maxSeverity, type Severity } from '../../../types/guard';
import { baseEvent, type Detector } from './types';

interface SettingRule {
  label: string;
  severity: (oldValue: unknown, newValue: unknown) => Severity;
}

const lowered = (high: Severity, other: Severity) => (oldValue: unknown, newValue: unknown) =>
  Number(newValue) < Number(oldValue) ? high : other;

export const GUILD_SETTING_RULES: Record<string, SettingRule> = {
  name: { label: 'Server name', severity: () => 'MEDIUM' },
  icon_hash: { label: 'Server icon', severity: () => 'MEDIUM' },
  banner_hash: { label: 'Server banner', severity: () => 'LOW' },
  splash_hash: { label: 'Invite background', severity: () => 'LOW' },
  vanity_url_code: { label: 'Vanity URL', severity: () => 'HIGH' },
  owner_id: { label: 'Server owner', severity: () => 'HIGH' },
  verification_level: { label: 'Verification level', severity: lowered('HIGH', 'LOW') },
  mfa_level: { label: '2FA requirement for moderation', severity: lowered('HIGH', 'LOW') },
  explicit_content_filter: { label: 'Explicit content filter', severity: lowered('MEDIUM', 'LOW') },
  default_message_notifications: { label: 'Default notification setting', severity: () => 'LOW' },
  rules_channel_id: { label: 'Rules channel', severity: () => 'LOW' },
  public_updates_channel_id: { label: 'Community updates channel', severity: () => 'LOW' },
  system_channel_id: { label: 'System messages channel', severity: () => 'LOW' },
  widget_enabled: { label: 'Server widget', severity: () => 'LOW' },
  afk_channel_id: { label: 'AFK channel', severity: () => 'INFO' },
  preferred_locale: { label: 'Community language', severity: () => 'INFO' },
};

/**
 * 9.10 Server settings protection. Every change is logged with its own risk;
 * legitimate edits stay low risk and only repeated changes reach thresholds.
 */
export const detectGuildUpdate: Detector = (entry, ctx) => {
  let severity: Severity = 'INFO';
  const changes: Array<{ key: string; label: string; old: unknown; new: unknown }> = [];
  for (const change of entry.changes) {
    const rule = GUILD_SETTING_RULES[change.key];
    const changeSeverity = rule ? rule.severity(change.old, change.new) : 'LOW';
    severity = maxSeverity(severity, changeSeverity);
    changes.push({ key: change.key, label: rule?.label ?? change.key, old: change.old ?? null, new: change.new ?? null });
  }
  if (changes.length === 0) return [];
  return [
    baseEvent(entry, ctx, {
      module: 'GUILD_UPDATE',
      eventType: 'GUILD_UPDATE',
      targetType: 'GUILD',
      targetId: ctx.guildId,
      baseSeverity: severity,
      details: { changes },
    }),
  ];
};
