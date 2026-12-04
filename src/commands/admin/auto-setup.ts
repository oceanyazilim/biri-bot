import { InteractionContextType, MessageFlags, SlashCommandBuilder } from 'discord.js';
import { buildSetupIntro, canRunSetup } from '../../components/setupWizard';
import type { SlashCommand } from '../../types/command';
import { replyError } from '../../utils/interactions';

/**
 * Builds the complete record label server. Shows a confirmation panel first;
 * the work itself runs from the Start Setup button (see components/setupWizard).
 */
const command: SlashCommand = {
  category: 'admin',
  audience: 'owner',
  cooldownMs: 10_000,
  data: new SlashCommandBuilder()
    .setName('auto-setup')
    .setDescription("Configure the server with Ocean's complete record label layout")
    .setContexts(InteractionContextType.Guild)
    .setDefaultMemberPermissions(0n),
  async execute(interaction, app) {
    if (!canRunSetup(interaction.member)) return replyError(interaction, 'Only the server owner or a member with the Administrator permission can run the setup.', 'Access Denied');
    await interaction.reply({ ...buildSetupIntro(interaction.user.id, app.setup.missingPermissions(interaction.guild)), flags: MessageFlags.Ephemeral });
  },
};

export default command;
