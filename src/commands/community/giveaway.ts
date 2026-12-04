import { ChannelType, InteractionContextType, MessageFlags, SlashCommandBuilder, type ChatInputCommandInteraction } from 'discord.js';
import type { App } from '../../core/App';
import { MAX_GIVEAWAY_DURATION_SEC } from '../../modules/giveaways/GiveawayService';
import { brandEmbed } from '../../modules/logging/embeds';
import { customId, type ComponentHandler, type SlashCommand } from '../../types/command';
import { discordTimestamp, parseDuration } from '../../utils/format';
import { replyError, replyResult } from '../../utils/interactions';

const idOption = (sub: import('discord.js').SlashCommandSubcommandBuilder, description: string) =>
  sub.addStringOption((o) => o.setName('id').setDescription(description).setRequired(true).setAutocomplete(true));

async function ownedGiveaway(interaction: ChatInputCommandInteraction<'cached'>, app: App) {
  const giveaway = await app.giveaways.get(interaction.options.getString('id', true));
  if (!giveaway || giveaway.guildId !== interaction.guildId) {
    await replyError(interaction, 'Giveaway not found.');
    return null;
  }
  return giveaway;
}

const command: SlashCommand = {
  category: 'giveaways',
  audience: 'admin',
  data: new SlashCommandBuilder()
    .setName('giveaway')
    .setDescription('Free-entry community giveaways')
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((s) =>
      s
        .setName('create')
        .setDescription('Start a giveaway')
        .addStringOption((o) => o.setName('title').setDescription('Giveaway title').setRequired(true).setMaxLength(256))
        .addStringOption((o) => o.setName('prize').setDescription('Prize description').setRequired(true).setMaxLength(2000))
        .addStringOption((o) => o.setName('duration').setDescription('How long it runs, e.g. 30m, 2h, 3d, 1w').setRequired(true).setMaxLength(20))
        .addIntegerOption((o) => o.setName('winners').setDescription('Number of winners (default 1)').setMinValue(1).setMaxValue(20))
        .addRoleOption((o) => o.setName('eligible-role').setDescription('Only members with this role may enter'))
        .addChannelOption((o) => o.setName('channel').setDescription('Channel (defaults to #giveaways)').addChannelTypes(ChannelType.GuildText)),
    )
    .addSubcommand((s) => idOption(s.setName('end').setDescription('End a giveaway now and pick winners'), 'Giveaway'))
    .addSubcommand((s) => idOption(s.setName('cancel').setDescription('Cancel a giveaway without winners'), 'Giveaway'))
    .addSubcommand((s) =>
      idOption(s.setName('reroll').setDescription('Pick new winners for an ended giveaway'), 'Giveaway').addIntegerOption((o) =>
        o.setName('winners').setDescription('How many new winners (default: original count)').setMinValue(1).setMaxValue(20),
      ),
    )
    .addSubcommand((s) => s.setName('list').setDescription('List recent giveaways')),
  async execute(interaction, app) {
    if (!(await app.access.isManagement(interaction.member))) return replyError(interaction, 'Only Management and administrators can manage giveaways.', 'Access Denied');
    const settings = await app.settings.get(interaction.guildId);
    if (!settings.modules.giveaways) return replyError(interaction, 'The giveaway module is disabled. Enable it with `/setup module`.');
    const sub = interaction.options.getSubcommand();

    if (sub === 'create') {
      const durationSec = parseDuration(interaction.options.getString('duration', true));
      if (!durationSec || durationSec < 60 || durationSec > MAX_GIVEAWAY_DURATION_SEC) return replyError(interaction, 'Use a duration between 1 minute and 60 days, e.g. `30m`, `2h`, `3d`.');
      const channelId = interaction.options.getChannel('channel')?.id ?? (await app.resources.id(interaction.guildId, 'channel:giveaways'));
      const channel = channelId ? interaction.guild.channels.cache.get(channelId) : undefined;
      if (!channel || channel.type !== ChannelType.GuildText) return replyError(interaction, 'Choose a text channel; no giveaway channel is configured.');
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const role = interaction.options.getRole('eligible-role');
      const giveaway = await app.giveaways.create(interaction.member, channel, {
        title: interaction.options.getString('title', true),
        prize: interaction.options.getString('prize', true),
        winnerCount: interaction.options.getInteger('winners') ?? 1,
        durationSec,
        eligibleRoleIds: role ? [role.id] : [],
      });
      return replyResult(interaction, { ok: true, title: 'Giveaway Started', message: `The giveaway is live in <#${channel.id}> and ends ${discordTimestamp(giveaway.endsAt, 'R')}.\nID: \`${giveaway.id}\`` });
    }
    if (sub === 'list') {
      const list = await app.giveaways.list(interaction.guildId);
      const lines = list.map((g) => `**${g.title}** — ${g.status.toLowerCase()} · ${g.status === 'ACTIVE' ? `ends ${discordTimestamp(g.endsAt, 'R')}` : `<#${g.channelId}>`}\n\`${g.id}\``);
      await interaction.reply({ embeds: [brandEmbed().setTitle('Giveaways').setDescription(lines.join('\n') || 'No giveaways yet.')], flags: MessageFlags.Ephemeral });
      return;
    }
    const giveaway = await ownedGiveaway(interaction, app);
    if (!giveaway) return;
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    if (sub === 'end') return replyResult(interaction, await app.giveaways.end(giveaway.id, interaction.user.id));
    if (sub === 'cancel') return replyResult(interaction, await app.giveaways.cancel(giveaway.id, interaction.guildId));
    if (sub === 'reroll') {
      const count = interaction.options.getInteger('winners');
      return replyResult(interaction, await app.giveaways.end(giveaway.id, interaction.user.id, { reroll: true, ...(count ? { count } : {}) }));
    }
  },
  async autocomplete(interaction, app) {
    const query = interaction.options.getFocused().toLowerCase();
    const list = await app.giveaways.list(interaction.guildId);
    await interaction.respond(
      list
        .filter((g) => !query || g.title.toLowerCase().includes(query) || g.id.includes(query))
        .slice(0, 25)
        .map((g) => ({ name: `${g.title} (${g.status.toLowerCase()})`.slice(0, 100), value: g.id })),
    );
  },
};

/** Enter / Leave buttons. Stable ids, so they keep working after restarts. */
export const giveawayHandler: ComponentHandler = {
  prefix: 'giveaway',
  async handle(interaction, app, [action, id]) {
    if (!interaction.isButton() || !id) return;
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const result = action === 'enter' ? await app.giveaways.enter(interaction.member, id) : await app.giveaways.leave(interaction.member, id);
    await replyResult(interaction, result);
  },
};

export const giveawayCustomId = (action: string, id: string) => customId('giveaway', action, id);

export default command;
