import { randomUUID } from 'node:crypto';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, type ButtonInteraction, type ChatInputCommandInteraction, type EmbedBuilder } from 'discord.js';
import { brandEmbed } from '../modules/logging/embeds';
import { customId, type ComponentHandler } from '../types/command';
import { BoundedTtlMap } from '../utils/collections';
import { replyError } from '../utils/interactions';

interface Pending {
  userId: string;
  guildId: string;
  run: (click: ButtonInteraction<'cached'>) => Promise<void>;
}

/** Short-lived confirmations for destructive actions (2 minutes). */
const pending = new BoundedTtlMap<string, Pending>(1_000, 2 * 60 * 1000);

export async function requestConfirmation(
  interaction: ChatInputCommandInteraction<'cached'>,
  embed: EmbedBuilder,
  confirmLabel: string,
  run: (click: ButtonInteraction<'cached'>) => Promise<void>,
): Promise<void> {
  const id = randomUUID().slice(0, 18);
  pending.set(id, { userId: interaction.user.id, guildId: interaction.guildId, run });
  await interaction.reply({
    embeds: [embed],
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(customId('confirm', 'yes', id)).setLabel(confirmLabel).setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId(customId('confirm', 'no', id)).setLabel('Cancel').setStyle(ButtonStyle.Secondary),
      ),
    ],
    flags: MessageFlags.Ephemeral,
    allowedMentions: { parse: [] },
  });
}

export const confirmHandler: ComponentHandler = {
  prefix: 'confirm',
  async handle(interaction, _app, [action, id]) {
    if (!interaction.isButton() || !id) return;
    const entry = pending.get(id);
    if (!entry || entry.guildId !== interaction.guildId) {
      await interaction.update({ embeds: [brandEmbed().setDescription('This confirmation has expired. Run the command again.')], components: [] });
      return;
    }
    if (entry.userId !== interaction.user.id) return replyError(interaction, 'This confirmation is not yours.');
    pending.delete(id);
    if (action !== 'yes') {
      await interaction.update({ embeds: [brandEmbed().setDescription('Cancelled. No action was taken.')], components: [] });
      return;
    }
    await entry.run(interaction);
  },
};
