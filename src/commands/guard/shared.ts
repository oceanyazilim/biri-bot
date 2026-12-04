import { PermissionFlagsBits, type ChatInputCommandInteraction, type RepliableInteraction } from 'discord.js';
import { MODE_LABELS, MODULE_LABELS } from '../../config/constants';
import type { App } from '../../core/App';
import { GUARD_MODULES, type ProtectionMode } from '../../types/guard';
import { replyError } from '../../utils/interactions';

export const MODULE_CHOICES = GUARD_MODULES.map((module) => ({ name: MODULE_LABELS[module], value: module }));

export const MODE_CHOICES: Array<{ name: string; value: ProtectionMode }> = [
  { name: 'Monitor — record only', value: 'MONITOR' },
  { name: 'Alert — record and notify administrators', value: 'ALERT' },
  { name: 'Active — remove manageable roles when a threshold is exceeded', value: 'ACTIVE' },
];

export function modeLabel(mode: ProtectionMode): string {
  return MODE_LABELS[mode];
}

/** Any member with the Administrator permission (read-only Auto Guard commands). */
export async function requireAdministrator(interaction: ChatInputCommandInteraction<'cached'>): Promise<boolean> {
  if (interaction.member.permissions.has(PermissionFlagsBits.Administrator)) return true;
  await replyError(interaction, 'Only members with the **Administrator** permission can use this command.', 'Access Denied');
  return false;
}

/** Server owner or an administrator explicitly authorised via /guard managers. */
export async function requireGuardManager(interaction: RepliableInteraction<'cached'>, app: App): Promise<boolean> {
  if (await app.trust.isGuardManager(interaction.member)) return true;
  await replyError(
    interaction,
    'Only the **server owner** or administrators the owner authorised with `/guard managers add` can do this.',
    'Access Denied',
  );
  return false;
}

export async function requireOwner(interaction: ChatInputCommandInteraction<'cached'>): Promise<boolean> {
  if (interaction.user.id === interaction.guild.ownerId) return true;
  await replyError(interaction, 'Only the **server owner** can use this command.', 'Access Denied');
  return false;
}
