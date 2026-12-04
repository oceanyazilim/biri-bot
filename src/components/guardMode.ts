import { COLORS, MODE_LABELS } from '../config/constants';
import { requireGuardManager } from '../commands/guard/shared';
import { brandEmbed } from '../modules/logging/embeds';
import type { ComponentHandler } from '../types/command';
import { replyError } from '../utils/interactions';

/** Confirmation for switching Auto Guard to ACTIVE mode. */
export const guardModeHandler: ComponentHandler = {
  prefix: 'gm',
  async handle(interaction, app, [action, actorId]) {
    if (!interaction.isButton()) return;
    if (interaction.user.id !== actorId) return replyError(interaction, 'This confirmation is not yours.');
    if (action !== 'confirm') {
      await interaction.update({ embeds: [brandEmbed(COLORS.muted).setTitle('Active mode was not enabled.')], components: [] });
      return;
    }
    if (!(await requireGuardManager(interaction, app))) return;
    const previous = await app.guardConfig.get(interaction.guildId);
    await app.guardConfig.update(interaction.guildId, { mode: 'ACTIVE', activatedById: interaction.user.id, activatedAt: new Date() });
    await app.reporter.recordConfigChange(
      interaction.guild,
      interaction.user.id,
      `Protection mode **${MODE_LABELS[previous.mode]}** → **${MODE_LABELS.ACTIVE}** (confirmed)`,
    );
    await interaction.update({
      embeds: [
        brandEmbed(COLORS.success)
          .setTitle('Active Protection Enabled')
          .setDescription('Manageable roles will be removed automatically during verified critical attacks.'),
      ],
      components: [],
    });
  },
};
