import { PermissionFlagsBits } from 'discord.js';
import type { SlashCommand } from '../../types/command';
import { moderationCommandBuilder, runModeration } from './shared';
import { forgetBans } from './unban';

const DELETE_CHOICES = [
  { name: 'Do not delete messages', value: 0 },
  { name: 'Last hour', value: 60 * 60 },
  { name: 'Last 6 hours', value: 6 * 60 * 60 },
  { name: 'Last 24 hours', value: 24 * 60 * 60 },
  { name: 'Last 3 days', value: 3 * 24 * 60 * 60 },
  { name: 'Last 7 days', value: 7 * 24 * 60 * 60 },
];

const command: SlashCommand = {
  category: 'moderation',
  audience: 'moderator',
  data: moderationCommandBuilder('ban', 'Ban a user from the server', PermissionFlagsBits.BanMembers)
    .addUserOption((option) => option.setName('user').setDescription('User to ban (can be selected by ID even if not in the server)').setRequired(true))
    .addStringOption((option) => option.setName('reason').setDescription('Reason for the ban').setMaxLength(400))
    .addIntegerOption((option) =>
      option
        .setName('delete-messages')
        .setDescription("Also delete the user's recent messages")
        .addChoices(...DELETE_CHOICES),
    ),
  async execute(interaction, app) {
    forgetBans(interaction.guildId);
    await runModeration(
      interaction,
      app,
      {
        action: 'BAN',
        command: '/ban',
        targetId: interaction.options.getUser('user', true).id,
        reason: interaction.options.getString('reason'),
        deleteMessageSeconds: interaction.options.getInteger('delete-messages') ?? 0,
      },
      'User Banned',
    );
  },
};

export default command;
