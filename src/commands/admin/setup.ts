import { AttachmentBuilder, InteractionContextType, MessageFlags, SlashCommandBuilder } from 'discord.js';
import { canRunSetup, runSetupWithProgress } from '../../components/setupWizard';
import { brandEmbed } from '../../modules/logging/embeds';
import { MODULE_KEYS, MODULE_LABELS, validateSettings, type ModuleKey } from '../../modules/settings/schema';
import type { SlashCommand } from '../../types/command';
import { clip } from '../../utils/format';
import { replyError, replySuccess } from '../../utils/interactions';

const MAX_IMPORT_BYTES = 256 * 1024;

const command: SlashCommand = {
  category: 'admin',
  audience: 'owner',
  cooldownMs: 5_000,
  data: new SlashCommandBuilder()
    .setName('setup')
    .setDescription('Inspect and maintain Ocean resources')
    .setContexts(InteractionContextType.Guild)
    .setDefaultMemberPermissions(0n)
    .addSubcommand((s) => s.setName('status').setDescription('Inspect Ocean resources and module status'))
    .addSubcommand((s) => s.setName('repair').setDescription('Recreate missing or invalid Ocean resources'))
    .addSubcommand((s) => s.setName('preview').setDescription('Show the planned configuration without making changes'))
    .addSubcommand((s) =>
      s
        .setName('module')
        .setDescription('Enable or disable a module')
        .addStringOption((o) => o.setName('module').setDescription('Module').setRequired(true).addChoices(...MODULE_KEYS.map((key) => ({ name: MODULE_LABELS[key], value: key }))))
        .addBooleanOption((o) => o.setName('enabled').setDescription('Enable the module?').setRequired(true)),
    )
    .addSubcommand((s) => s.setName('sync').setDescription('Synchronise panels, permissions and saved resource references'))
    .addSubcommand((s) => s.setName('export').setDescription('Export the non-sensitive Ocean configuration'))
    .addSubcommand((s) =>
      s
        .setName('import')
        .setDescription('Validate and import a configuration file')
        .addAttachmentOption((o) => o.setName('file').setDescription('A JSON file created by /setup export').setRequired(true)),
    ),
  async execute(interaction, app) {
    if (!canRunSetup(interaction.member)) return replyError(interaction, 'Only the server owner or a member with the Administrator permission can use this command.', 'Access Denied');
    const sub = interaction.options.getSubcommand();
    const guild = interaction.guild;

    switch (sub) {
      case 'status': {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const [status, settings] = await Promise.all([app.setup.status(guild), app.settings.get(guild.id)]);
        const voice = await app.tempVoice.getConfig(guild.id);
        const guard = await app.guardConfig.get(guild.id);
        const missingPermissions = app.setup.missingPermissions(guild);
        const embed = brandEmbed()
          .setTitle('Ocean — Setup Status')
          .addFields(
            { name: 'Modules', value: MODULE_KEYS.map((key) => `${settings.modules[key] ? 'Enabled ' : 'Disabled'} · ${MODULE_LABELS[key]}`).join('\n') },
            { name: `Healthy resources (${status.healthy.length})`, value: clip(status.healthy.join(', ') || 'None', 1024) },
            { name: `Missing resources (${status.missing.length})`, value: clip(status.missing.join(', ') || 'None', 1024) },
            { name: `Not set up yet (${status.untracked.length})`, value: clip(status.untracked.join(', ') || 'None', 1024) },
            { name: 'Voice system', value: voice?.enabled ? `Active · <#${voice.creatorChannelId}>` : 'Not active', inline: true },
            { name: 'Auto Guard', value: guard.enabled ? `Enabled · ${guard.mode.toLowerCase()} mode` : 'Disabled', inline: true },
            { name: 'Bot permissions', value: missingPermissions.length > 0 ? `Missing: ${missingPermissions.join(', ')}` : 'All required permissions granted', inline: true },
          );
        const hints = [...(status.missing.length > 0 ? ['Run `/setup repair` to recreate missing resources.'] : []), ...(status.untracked.length > 0 ? ['Run `/auto-setup` to create the remaining layout.'] : [])];
        if (hints.length > 0) embed.setDescription(hints.join('\n'));
        await interaction.editReply({ embeds: [embed], allowedMentions: { parse: [] } });
        return;
      }
      case 'repair':
      case 'preview': {
        const missing = app.setup.missingPermissions(guild);
        if (sub === 'repair' && missing.length > 0) return replyError(interaction, `Ocean is missing permissions: **${missing.join(', ')}**.`);
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        await runSetupWithProgress(interaction, app, sub);
        return;
      }
      case 'module': {
        const key = interaction.options.getString('module', true) as ModuleKey;
        if (!MODULE_KEYS.includes(key)) return replyError(interaction, 'Unknown module.');
        const enabled = interaction.options.getBoolean('enabled', true);
        await app.settings.setModule(guild.id, key, enabled);
        await app.reporter.recordConfigChange(guild, interaction.user.id, `Module ${MODULE_LABELS[key]} ${enabled ? 'enabled' : 'disabled'}`);
        return replySuccess(
          interaction,
          `**${MODULE_LABELS[key]}** is now ${enabled ? 'enabled' : 'disabled'}.${enabled ? ' Run `/setup repair` to create any channels it needs.' : ''}`,
          'Module Updated',
        );
      }
      case 'sync': {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const lines: string[] = [];
        const settings = await app.settings.get(guild.id);
        const attempt = async (label: string, task: () => Promise<string>) => {
          try {
            lines.push(`• ${label}: ${await task()}`);
          } catch (error) {
            lines.push(`• ${label}: ${error instanceof Error ? error.message : String(error)}`);
          }
        };
        const permissions = await app.setup.syncPermissions(guild);
        lines.push(`• Permissions: ${permissions.updated} channels synchronised${permissions.failed.length > 0 ? `, ${permissions.failed.length} failed` : ''}`);
        if (settings.modules.tickets) await attempt('Ticket panel', () => app.tickets.publishPanel(guild));
        if (settings.modules.rules) await attempt('Rules', () => app.rules.sync(guild));
        await attempt('Tickets', async () => {
          const result = await app.tickets.reconcile(guild);
          return `${result.active} active, ${result.repaired} repaired`;
        });
        app.statistics.schedule(guild, 1_000);
        lines.push('• Statistics: refresh scheduled');
        app.resources.invalidate(guild.id);
        await interaction.editReply({ embeds: [brandEmbed().setTitle('Synchronisation Complete').setDescription(clip(lines.join('\n'), 4000))], allowedMentions: { parse: [] } });
        return;
      }
      case 'export': {
        const settings = await app.settings.get(guild.id);
        // Settings never contain tokens, credentials or ticket conversations; IDs are not exported because they are server specific.
        const payload = { format: 'ocean-config', version: 1, exportedAt: new Date().toISOString(), settings };
        await interaction.reply({
          embeds: [brandEmbed().setTitle('Configuration Export').setDescription('Non-sensitive configuration only. No tokens, credentials or ticket conversations are included.')],
          files: [new AttachmentBuilder(Buffer.from(JSON.stringify(payload, null, 2), 'utf8'), { name: `ocean-config-${guild.id}.json` })],
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      case 'import': {
        const file = interaction.options.getAttachment('file', true);
        if (file.size > MAX_IMPORT_BYTES || !file.name.toLowerCase().endsWith('.json')) return replyError(interaction, 'Upload a JSON file created by `/setup export` (max 256 KB).');
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        let parsed: unknown;
        try {
          // Only Discord's own attachment CDN is read, and only as JSON text.
          const url = new URL(file.url);
          if (url.protocol !== 'https:' || !/(^|\.)discordapp\.(com|net)$|(^|\.)discord\.com$/.test(url.hostname)) throw new Error('Unexpected attachment host');
          const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
          const body = await response.text();
          if (body.length > MAX_IMPORT_BYTES) throw new Error('File too large');
          parsed = JSON.parse(body);
        } catch {
          return replyError(interaction, 'The file could not be read as JSON.');
        }
        const document = parsed as { format?: unknown; settings?: unknown };
        if (document.format !== 'ocean-config') return replyError(interaction, 'This is not an Ocean configuration export.');
        const validation = validateSettings(document.settings);
        if (!validation.ok) return replyError(interaction, `The configuration is invalid:\n${validation.issues.map((issue) => `• ${issue}`).join('\n')}`);
        await app.settings.replace(guild.id, validation.data);
        await app.reporter.recordConfigChange(guild, interaction.user.id, 'Configuration imported');
        return replySuccess(interaction, 'The configuration was validated and imported. Run `/setup sync` to apply it to the published panels.', 'Configuration Imported');
      }
      default:
        return replyError(interaction, 'Unknown subcommand.');
    }
  },
};

export default command;
