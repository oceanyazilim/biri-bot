import { PermissionFlagsBits, type AutocompleteInteraction, type Guild } from 'discord.js';
import type { SlashCommand } from '../../types/command';
import { BoundedTtlMap } from '../../utils/collections';
import { replyError } from '../../utils/interactions';
import { moderationCommandBuilder, runModeration } from './shared';

interface BanEntry {
  id: string;
  label: string;
}

/** Ban lists are cached briefly so typing in the autocomplete box does not refetch on every key. */
const banCache = new BoundedTtlMap<string, Promise<BanEntry[]>>(500, 30_000);

/** Call after the ban list changed. */
export function forgetBans(guildId: string): void {
  banCache.delete(guildId);
}

function bansOf(guild: Guild): Promise<BanEntry[]> {
  const cached = banCache.get(guild.id);
  if (cached) return cached;
  const request = guild.bans
    .fetch({ limit: 1000 })
    .then((bans) => [...bans.values()].map((ban) => ({ id: ban.user.id, label: `${ban.user.tag}${ban.reason ? ` — ${ban.reason}` : ''}` })))
    .catch(() => [] as BanEntry[]);
  banCache.set(guild.id, request);
  return request;
}

/** Suggests banned users matching what the moderator typed (name, tag, reason or id). */
export async function suggestBans(interaction: AutocompleteInteraction<'cached'>): Promise<void> {
  const query = interaction.options.getFocused().toLowerCase();
  const bans = await bansOf(interaction.guild);
  const matches = bans
    .filter((ban) => !query || ban.id.includes(query) || ban.label.toLowerCase().includes(query))
    .slice(0, 25)
    .map((ban) => ({ name: `${ban.label} (${ban.id})`.slice(0, 100), value: ban.id }));
  await interaction.respond(matches);
}

const command: SlashCommand = {
  category: 'moderation',
  audience: 'moderator',
  data: moderationCommandBuilder('unban', 'Lift a ban', PermissionFlagsBits.BanMembers)
    .addStringOption((option) =>
      option.setName('user').setDescription('Banned user (start typing to search) or user ID').setRequired(true).setAutocomplete(true),
    )
    .addStringOption((option) => option.setName('reason').setDescription('Reason for lifting the ban').setMaxLength(400)),
  async execute(interaction, app) {
    const raw = interaction.options.getString('user', true).trim();
    const id = /^<@!?(\d{17,20})>$/.exec(raw)?.[1] ?? /^(\d{17,20})$/.exec(raw)?.[1];
    if (!id) return replyError(interaction, 'Pick a user from the list or enter a valid user ID.');
    const permabanned = await app.yargi.find(interaction.guildId, id);
    if (permabanned) {
      return replyError(
        interaction,
        `<@${id}> is permanently banned. The ban cannot be lifted with \`/unban\`; Ocean would ban them again.\n` +
          'Only authorized operators can lift it with the **`.unpermaban`** command.',
      );
    }
    forgetBans(interaction.guildId);
    await runModeration(interaction, app, { action: 'UNBAN', command: '/unban', targetId: id, reason: interaction.options.getString('reason') }, 'Ban Lifted');
  },
  autocomplete: suggestBans,
};

export default command;
