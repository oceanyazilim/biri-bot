import { ActionRowBuilder, ChannelType, InteractionContextType, MessageFlags, ModalBuilder, SlashCommandBuilder, TextInputBuilder, TextInputStyle } from 'discord.js';
import type { App } from '../../core/App';
import { parseHexColor } from '../../modules/logging/embeds';
import { DEFAULT_RULES, DEFAULT_RULES_FOOTER, DEFAULT_RULES_TITLE } from '../../modules/settings/defaults';
import { SettingsValidationError } from '../../modules/settings/SettingsService';
import { customId, type ComponentHandler, type SlashCommand } from '../../types/command';
import { replyError, replySuccess } from '../../utils/interactions';

const MODAL_LIMIT = 4000;
const MAX_FILE_BYTES = 64 * 1024;

async function publishIfPresent(app: App, guild: import('discord.js').Guild): Promise<string> {
  if (!(await app.resources.get(guild.id, 'message:rules'))) return 'Run `/rules publish` to post them.';
  return app.rules.publish(guild);
}

const command: SlashCommand = {
  category: 'admin',
  audience: 'admin',
  data: new SlashCommandBuilder()
    .setName('rules')
    .setDescription('Manage the community rules panel')
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((s) =>
      s
        .setName('publish')
        .setDescription('Publish the official rules panel')
        .addChannelOption((o) => o.setName('channel').setDescription('Rules channel (defaults to the configured one)').addChannelTypes(ChannelType.GuildText)),
    )
    .addSubcommand((s) =>
      s
        .setName('edit')
        .setDescription('Edit the rules content')
        .addAttachmentOption((o) => o.setName('file').setDescription('Optional .txt or .md file for rules longer than 4,000 characters')),
    )
    .addSubcommand((s) => s.setName('preview').setDescription('Privately preview the current rules'))
    .addSubcommand((s) => s.setName('reset').setDescription('Restore the default Ocean rules'))
    .addSubcommand((s) => s.setName('sync').setDescription('Synchronise (or recreate) the rules message'))
    .addSubcommand((s) =>
      s
        .setName('settings')
        .setDescription('Configure the rules channel and appearance')
        .addChannelOption((o) => o.setName('channel').setDescription('Rules channel').addChannelTypes(ChannelType.GuildText))
        .addStringOption((o) => o.setName('title').setDescription('Panel title').setMaxLength(256))
        .addStringOption((o) => o.setName('footer').setDescription('Panel footer').setMaxLength(2048))
        .addStringOption((o) => o.setName('color').setDescription('Accent colour, e.g. #FFFFFF').setMaxLength(7))
        .addBooleanOption((o) => o.setName('show-logo').setDescription('Show the Ocean logo (when configured)')),
    ),
  async execute(interaction, app) {
    if (!(await app.access.isManagement(interaction.member))) return replyError(interaction, 'Only Management and administrators can manage the rules.', 'Access Denied');
    const sub = interaction.options.getSubcommand();
    const guild = interaction.guild;
    const safely = async (task: () => Promise<string>, title: string) => {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      try {
        await replySuccess(interaction, await task(), title);
      } catch (error) {
        const message = error instanceof SettingsValidationError ? error.issues.join('\n') : error instanceof Error ? error.message : String(error);
        await replyError(interaction, message);
      }
    };

    switch (sub) {
      case 'publish':
        return safely(() => app.rules.publish(guild, { channelId: interaction.options.getChannel('channel')?.id }), 'Rules Published');
      case 'sync':
        return safely(() => app.rules.sync(guild), 'Rules Synchronised');
      case 'preview': {
        const messages = await app.rules.preview(guild.id);
        await interaction.reply({ embeds: messages[0] ?? [], flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
        for (const extra of messages.slice(1)) await interaction.followUp({ embeds: extra, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
        return;
      }
      case 'reset':
        return safely(async () => {
          await app.settings.update(guild.id, (current) => ({ ...current, rules: { ...current.rules, title: DEFAULT_RULES_TITLE, content: DEFAULT_RULES, footer: DEFAULT_RULES_FOOTER } }), 'rules.content');
          return `The default Ocean rules were restored. ${await publishIfPresent(app, guild)}`;
        }, 'Rules Reset');
      case 'edit': {
        const file = interaction.options.getAttachment('file');
        if (file) {
          if (file.size > MAX_FILE_BYTES || !/\.(txt|md)$/i.test(file.name)) return replyError(interaction, 'Upload a .txt or .md file up to 64 KB.');
          return safely(async () => {
            const url = new URL(file.url);
            if (url.protocol !== 'https:' || !/(^|\.)discordapp\.(com|net)$|(^|\.)discord\.com$/.test(url.hostname)) throw new Error('Unexpected attachment host.');
            const content = (await (await fetch(url, { signal: AbortSignal.timeout(10_000) })).text()).trim();
            if (!content) throw new Error('The file is empty.');
            await app.settings.set(guild.id, 'rules.content', content);
            return `The rules were updated (${content.length} characters). ${await publishIfPresent(app, guild)}`;
          }, 'Rules Updated');
        }
        const current = (await app.settings.get(guild.id)).rules.content;
        if (current.length > MODAL_LIMIT) return replyError(interaction, `The current rules are longer than ${MODAL_LIMIT} characters. Use \`/rules edit file:\` with a .txt or .md file.`);
        await interaction.showModal(
          new ModalBuilder()
            .setCustomId(customId('rules', 'edit', interaction.user.id))
            .setTitle('Edit Rules')
            .addComponents(
              new ActionRowBuilder<TextInputBuilder>().addComponents(
                new TextInputBuilder().setCustomId('content').setLabel('Rules (Markdown supported)').setStyle(TextInputStyle.Paragraph).setMaxLength(MODAL_LIMIT).setRequired(true).setValue(current),
              ),
            ),
        );
        return;
      }
      case 'settings':
        return safely(async () => {
          const changes: string[] = [];
          const channel = interaction.options.getChannel('channel');
          if (channel) {
            await app.resources.set(guild.id, 'channel:rules', 'TEXT', channel.id);
            changes.push(`Channel: <#${channel.id}>`);
          }
          const color = interaction.options.getString('color');
          if (color !== null && parseHexColor(color) === null) throw new Error('Use a hex colour such as #FFFFFF.');
          await app.settings.update(guild.id, (current) => {
            const rules = { ...current.rules };
            const title = interaction.options.getString('title');
            const footer = interaction.options.getString('footer');
            const showLogo = interaction.options.getBoolean('show-logo');
            if (title) {
              rules.title = title;
              changes.push(`Title: ${title}`);
            }
            if (footer !== null) {
              rules.footer = footer;
              changes.push('Footer updated');
            }
            if (color) {
              rules.color = (color.startsWith('#') ? color : `#${color}`).toUpperCase();
              changes.push(`Colour: ${rules.color}`);
            }
            if (showLogo !== null) {
              rules.showLogo = showLogo;
              changes.push(`Logo: ${showLogo ? 'shown' : 'hidden'}`);
            }
            return { ...current, rules };
          }, 'rules');
          if (changes.length === 0) throw new Error('Choose at least one setting to change.');
          return `${changes.join('\n')}\n\n${await publishIfPresent(app, guild)}`;
        }, 'Rules Settings Updated');
      default:
        return replyError(interaction, 'Unknown subcommand.');
    }
  },
};

/** Saves the rules edited in the modal and updates the published panel. */
export const rulesModalHandler: ComponentHandler = {
  prefix: 'rules',
  async handle(interaction, app, [action, ownerId]) {
    if (action !== 'edit' || !interaction.isModalSubmit() || interaction.user.id !== ownerId) return;
    if (!(await app.access.isManagement(interaction.member))) return replyError(interaction, 'Only Management and administrators can manage the rules.', 'Access Denied');
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      await app.settings.set(interaction.guildId, 'rules.content', interaction.fields.getTextInputValue('content').trim());
      await replySuccess(interaction, `The rules were updated. ${await publishIfPresent(app, interaction.guild)}`, 'Rules Updated');
    } catch (error) {
      await replyError(interaction, error instanceof SettingsValidationError ? error.issues.join('\n') : error instanceof Error ? error.message : String(error));
    }
  },
};

export default command;
