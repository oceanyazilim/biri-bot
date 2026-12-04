import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { COLORS } from '../config/constants';
import type { IncidentWithRoles } from '../database/repositories/types';
import { requireGuardManager } from '../commands/guard/shared';
import { previewRestore, restoreRoles, RESTORE_STATUS_TEXT, type RestorePreviewItem } from '../modules/guard/recovery/RoleRestorer';
import { brandEmbed } from '../modules/logging/embeds';
import { customId, type ComponentHandler } from '../types/command';
import { clip, discordTimestamp, roleMention, userMention } from '../utils/format';
import { replyError } from '../utils/interactions';

export function buildRestorePrompt(incident: IncidentWithRoles, items: RestorePreviewItem[], actorId: string, targetId: string) {
  const restorable = items.filter((item) => item.status === 'RESTORABLE').length;
  const privileged = items.filter((item) => item.status === 'PRIVILEGED').length;
  const lines = items.map((item) => `${roleMention(item.roleId)} \`${item.roleName}\` — ${RESTORE_STATUS_TEXT[item.status]}`);

  const embed = brandEmbed(COLORS.warning)
    .setTitle('Role Restore: Confirmation Required')
    .setDescription(
      `Roles removed from ${userMention(targetId)} ${discordTimestamp(incident.createdAt, 'R')} are listed below.\n` +
        'Only roles that still exist and that the bot can assign will be restored.',
    )
    .addFields(
      { name: 'Recorded Roles', value: clip(lines.join('\n') || 'No records') },
      { name: 'Incident', value: `\`${incident.id}\``, inline: true },
      { name: 'Safe to Restore', value: `${restorable} role(s)`, inline: true },
      { name: 'Privileged Roles', value: `${privileged} role(s)`, inline: true },
    );
  if (privileged > 0) {
    embed.addFields({
      name: 'Caution',
      value: 'Privileged roles (Administrator, Manage Roles, etc.) are only restored deliberately, using the **Restore Including Privileged** button.',
    });
  }
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(customId('gi', 'safe', incident.id, actorId))
      .setLabel('Restore Safe Roles')
      .setStyle(ButtonStyle.Success)
      .setDisabled(restorable === 0),
    new ButtonBuilder()
      .setCustomId(customId('gi', 'all', incident.id, actorId))
      .setLabel('Restore Including Privileged')
      .setStyle(ButtonStyle.Danger)
      .setDisabled(restorable + privileged === 0 || privileged === 0),
    new ButtonBuilder().setCustomId(customId('gi', 'cancel', incident.id, actorId)).setLabel('Cancel').setStyle(ButtonStyle.Secondary),
  );
  return { embeds: [embed], components: [row] };
}

export const guardRestoreHandler: ComponentHandler = {
  prefix: 'gi',
  async handle(interaction, app, [action, incidentId, actorId]) {
    if (!interaction.isButton() || !action || !incidentId) return;
    if (interaction.user.id !== actorId) return replyError(interaction, 'This confirmation is not yours.');
    if (action === 'cancel') {
      await interaction.update({ embeds: [brandEmbed(COLORS.muted).setTitle('Role Restore Cancelled')], components: [] });
      return;
    }
    // Re-validate authorization: the button may be clicked long after it was shown.
    if (!(await requireGuardManager(interaction, app))) return;

    const incident = await app.repos.guard.getIncident(incidentId);
    if (!incident || incident.guildId !== interaction.guildId) return replyError(interaction, 'Incident record not found.');
    const member = await interaction.guild.members.fetch(incident.executorId).catch(() => null);
    if (!member) return replyError(interaction, 'The user is no longer in the server.');

    await interaction.deferUpdate();
    const items = previewRestore(interaction.guild, member, incident);
    const includePrivileged = action === 'all';
    const result = await restoreRoles(member, items, includePrivileged, `Ocean Auto Guard: ${interaction.user.tag} approved role restore (incident ${incident.id})`);

    const now = new Date();
    for (const roleId of result.restored) {
      await app.repos.guard.updateSnapshot(incident.id, roleId, { restored: true, restoredAt: now }).catch(() => undefined);
    }
    const stillPending = items.filter(
      (item) => (item.status === 'RESTORABLE' || item.status === 'PRIVILEGED') && !result.restored.includes(item.roleId),
    );
    if (stillPending.length === 0) {
      await app.repos.guard.updateIncident(incident.id, { restoredAt: now, restoredById: interaction.user.id }).catch(() => undefined);
    }
    await app.reporter.recordConfigChange(
      interaction.guild,
      interaction.user.id,
      `Restored ${result.restored.length} role(s) to ${userMention(member.id)}${includePrivileged ? ' (including privileged roles)' : ''}`,
      { incidentId: incident.id, restored: result.restored, failed: result.failed },
    );

    const embed = brandEmbed(result.failed.length === 0 ? COLORS.success : COLORS.warning)
      .setTitle('Role Restore Complete')
      .addFields(
        { name: `Restored (${result.restored.length})`, value: clip(result.restored.map(roleMention).join(', ') || 'None') },
        {
          name: `Failed (${result.failed.length})`,
          value: clip(result.failed.map((f) => `${roleMention(f.roleId)} — ${f.reason}`).join('\n') || 'None'),
        },
      );
    if (stillPending.length > 0 && !includePrivileged) {
      embed.addFields({ name: 'Pending', value: `${stillPending.length} role(s) not restored (privileged roles require separate confirmation).` });
    }
    await interaction.editReply({ embeds: [embed], components: [] });
  },
};
