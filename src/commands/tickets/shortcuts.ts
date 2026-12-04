import { InteractionContextType, SlashCommandBuilder } from 'discord.js';
import type { SlashCommand } from '../../types/command';
import { replyError } from '../../utils/interactions';
import { announce, resolveTicket, startClose } from './shared';

/** `/add user:@Collaborator` — shortcut used in the reference ticket workflow. */
export const addCommand: SlashCommand = {
  category: 'tickets',
  data: new SlashCommandBuilder()
    .setName('add')
    .setDescription('Add a member to this ticket')
    .setContexts(InteractionContextType.Guild)
    .addUserOption((o) => o.setName('user').setDescription('Member to add').setRequired(true)),
  async execute(interaction, app) {
    const ticket = await resolveTicket(interaction, app);
    if (!ticket) return;
    const user = interaction.options.getUser('user', true);
    const member = interaction.options.getMember('user') ?? (await interaction.guild.members.fetch(user.id).catch(() => null));
    if (!member) return replyError(interaction, 'That member is not in this server.');
    await announce(interaction, await app.tickets.addMember(interaction.member, ticket, member));
  },
};

/** `/remove user:@Collaborator` */
export const removeCommand: SlashCommand = {
  category: 'tickets',
  data: new SlashCommandBuilder()
    .setName('remove')
    .setDescription('Remove an added member from this ticket')
    .setContexts(InteractionContextType.Guild)
    .addUserOption((o) => o.setName('user').setDescription('Member to remove').setRequired(true)),
  async execute(interaction, app) {
    const ticket = await resolveTicket(interaction, app);
    if (!ticket) return;
    await announce(interaction, await app.tickets.removeMember(interaction.member, ticket, interaction.options.getUser('user', true).id));
  },
};

/** `/close` */
export const closeCommand: SlashCommand = {
  category: 'tickets',
  data: new SlashCommandBuilder()
    .setName('close')
    .setDescription('Close this ticket')
    .setContexts(InteractionContextType.Guild)
    .addStringOption((o) => o.setName('reason').setDescription('Closing reason').setMaxLength(500)),
  async execute(interaction, app) {
    const ticket = await resolveTicket(interaction, app);
    if (!ticket) return;
    await startClose(interaction, app, ticket);
  },
};
