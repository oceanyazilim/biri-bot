import {
  ApplicationCommandOptionType,
  InteractionContextType,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type APIApplicationCommandOption,
} from 'discord.js';
import type { App } from '../../core/App';
import { brandEmbed } from '../../modules/logging/embeds';
import type { CommandCategory, SlashCommand } from '../../types/command';
import { clip } from '../../utils/format';

export const CATEGORY_LABELS: Record<CommandCategory, string> = {
  general: 'General',
  tickets: 'Tickets',
  demos: 'Demo Submissions',
  voice: 'Voice Channels',
  moderation: 'Moderation',
  guard: 'Auto Guard',
  admin: 'Administration',
  giveaways: 'Giveaways',
  playlists: 'Playlists',
};

const CATEGORY_ORDER: CommandCategory[] = ['general', 'tickets', 'demos', 'voice', 'moderation', 'guard', 'admin', 'giveaways', 'playlists'];

/** Ticket subcommands every participant can use; the rest are staff only. */
const PUBLIC_TICKET_SUBCOMMANDS = new Set(['add', 'remove', 'close']);
const DEMO_SUBCOMMANDS = new Set(['claim', 'unclaim', 'transfer', 'priority', 'status', 'note', 'info', 'transcript', 'list']);

function lines(command: SlashCommand, filter?: (sub: string) => boolean): string[] {
  const json = command.data.toJSON();
  const options = (json.options ?? []) as APIApplicationCommandOption[];
  const subs = options.flatMap((option) => {
    if (option.type === ApplicationCommandOptionType.Subcommand) return [{ name: option.name, description: option.description }];
    if (option.type === ApplicationCommandOptionType.SubcommandGroup) {
      return (option.options ?? []).map((sub) => ({ name: `${option.name} ${sub.name}`, description: sub.description }));
    }
    return [];
  });
  if (subs.length === 0) return [`\`/${json.name}\` — ${json.description}`];
  return subs.filter((sub) => !filter || filter(sub.name)).map((sub) => `\`/${json.name} ${sub.name}\` — ${sub.description}`);
}

/**
 * Builds the help sections visible to a member. Commands are shown only when the
 * member can actually run them (the commands still validate access themselves).
 */
export async function helpSections(app: App, member: Parameters<App['access']['canUse']>[0]): Promise<Array<{ name: string; value: string }>> {
  const sections = new Map<CommandCategory, string[]>();
  const add = (category: CommandCategory, entries: string[]) => sections.set(category, [...(sections.get(category) ?? []), ...entries]);
  const ticketStaff = await app.tickets.canManage(member);
  for (const command of app.commands.values()) {
    if (command.data.name === 'ticket') {
      add('tickets', lines(command, (sub) => PUBLIC_TICKET_SUBCOMMANDS.has(sub)));
      if (ticketStaff) {
        add('demos', lines(command, (sub) => DEMO_SUBCOMMANDS.has(sub)));
        if (await app.access.isManagement(member)) add('tickets', lines(command, (sub) => sub === 'panel' || sub === 'settings'));
        add('tickets', lines(command, (sub) => sub === 'reopen' || sub === 'rename'));
      }
      continue;
    }
    if (command.data.name === 'voice') {
      add('voice', lines(command, (sub) => sub !== 'hub' || member.permissions.has(PermissionFlagsBits.ManageGuild)));
      continue;
    }
    if (!(await app.access.canUse(member, command.audience))) continue;
    add(command.category, lines(command));
  }
  return CATEGORY_ORDER.filter((category) => sections.has(category)).map((category) => ({
    name: CATEGORY_LABELS[category],
    value: clip([...new Set(sections.get(category))].join('\n'), 1024),
  }));
}

const command: SlashCommand = {
  category: 'general',
  data: new SlashCommandBuilder().setName('help').setDescription('Show the commands you can use').setContexts(InteractionContextType.Guild),
  async execute(interaction, app) {
    const fields = await helpSections(app, interaction.member);
    const ticketChannel = await app.resources.id(interaction.guildId, 'channel:tickets');
    const voiceCreator = (await app.tempVoice.getConfig(interaction.guildId))?.creatorChannelId;
    const intro = [
      ticketChannel ? `Submit your music in <#${ticketChannel}>.` : null,
      voiceCreator ? `Join <#${voiceCreator}> to create your own voice channel.` : null,
    ].filter(Boolean);
    const embeds = [brandEmbed().setTitle('Ocean — Commands').setDescription(intro.join('\n') || 'Commands available to you.')];
    // An embed holds 25 fields and 6,000 characters; spread long help over several embeds.
    let current = embeds[0]!;
    let size = 200;
    for (const field of fields) {
      if (size + field.name.length + field.value.length > 5_500) {
        current = brandEmbed();
        embeds.push(current);
        size = 0;
      }
      current.addFields(field);
      size += field.name.length + field.value.length;
    }
    await interaction.reply({ embeds: embeds.slice(0, 10), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  },
};

export default command;
