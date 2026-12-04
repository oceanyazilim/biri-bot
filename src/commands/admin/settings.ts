import { InteractionContextType, SlashCommandBuilder } from 'discord.js';
import { openSettingsPanel } from '../../components/settingsPanel';
import type { SlashCommand } from '../../types/command';

const command: SlashCommand = {
  category: 'admin',
  audience: 'admin',
  data: new SlashCommandBuilder().setName('settings').setDescription('Open the Ocean configuration panel').setContexts(InteractionContextType.Guild),
  async execute(interaction, app) {
    await openSettingsPanel(interaction, app);
  },
};

export default command;
