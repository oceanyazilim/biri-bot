import { PermissionFlagsBits } from 'discord.js';
import type { SlashCommand } from '../../types/command';
import { moderationCommandBuilder, runModeration } from './shared';

const command: SlashCommand = {
  category: 'moderation',
  audience: 'moderator',
  data: moderationCommandBuilder('kick', 'Remove a member from the server', PermissionFlagsBits.KickMembers)
    .addUserOption((option) => option.setName('user').setDescription('Member to kick').setRequired(true))
    .addStringOption((option) => option.setName('reason').setDescription('Reason for the kick').setMaxLength(400)),
  async execute(interaction, app) {
    await runModeration(
      interaction,
      app,
      { action: 'KICK', command: '/kick', targetId: interaction.options.getUser('user', true).id, reason: interaction.options.getString('reason') },
      'Member Kicked',
    );
  },
};

export default command;
