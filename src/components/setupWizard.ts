import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
  type GuildMember,
  type RepliableInteraction,
} from 'discord.js';
import type { App } from '../core/App';
import { brandEmbed } from '../modules/logging/embeds';
import { MODULE_KEYS, MODULE_LABELS, type GuildSettingsData, type ModuleKey } from '../modules/settings/schema';
import { SETUP_STEPS, stepIcon, type SetupMode, type SetupProgress, type SetupReport } from '../modules/setup/SetupService';
import { customId, type ComponentHandler } from '../types/command';
import { clip } from '../utils/format';
import { replyError } from '../utils/interactions';

/** Modules that can be toggled before installation (logging and announcements are always available). */
const INSTALLABLE: readonly ModuleKey[] = MODULE_KEYS.filter((key) => key !== 'logging' && key !== 'announcements');

/** `/auto-setup` may only be run by the server owner or a member with the Administrator permission. */
export function canRunSetup(member: GuildMember): boolean {
  return member.id === member.guild.ownerId || member.permissions.has(PermissionFlagsBits.Administrator);
}

export function buildSetupIntro(userId: string, missing: string[]) {
  const embed = brandEmbed()
    .setTitle('Ocean — Server Setup')
    .setDescription(
      "Configure your server with Ocean's complete record label management system.\n\n" +
        'The setup includes community channels, server statistics, demo submissions, staff channels, moderation systems, and voice channels.\n\n' +
        'Existing channels and roles are detected and reused. Nothing unrelated is changed or deleted, and running the setup again never creates duplicates.',
    );
  if (missing.length > 0) {
    embed.addFields({ name: 'Missing permissions', value: `Ocean needs: **${missing.join(', ')}**. Grant them before starting.` });
  }
  return {
    embeds: [embed],
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(customId('setup', 'start', userId)).setLabel('Start Setup').setStyle(ButtonStyle.Primary).setDisabled(missing.length > 0),
        new ButtonBuilder().setCustomId(customId('setup', 'advanced', userId)).setLabel('Advanced Settings').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(customId('setup', 'cancel', userId)).setLabel('Cancel').setStyle(ButtonStyle.Secondary),
      ),
    ],
  };
}

function buildAdvanced(userId: string, settings: GuildSettingsData) {
  return {
    embeds: [
      brandEmbed()
        .setTitle('Ocean — Advanced Settings')
        .setDescription('Select the modules to install. Your selection is saved immediately and can be changed later with `/setup module` or `/settings`.')
        .addFields({
          name: 'Modules',
          value: INSTALLABLE.map((key) => `${settings.modules[key] ? 'Enabled ' : 'Disabled'} · ${MODULE_LABELS[key]}`).join('\n'),
        }),
    ],
    components: [
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(customId('setup', 'modules', userId))
          .setPlaceholder('Modules to install')
          .setMinValues(0)
          .setMaxValues(INSTALLABLE.length)
          .addOptions(INSTALLABLE.map((key) => ({ label: MODULE_LABELS[key], value: key, default: settings.modules[key] }))),
      ),
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(customId('setup', 'start', userId)).setLabel('Start Setup').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId(customId('setup', 'back', userId)).setLabel('Back').setStyle(ButtonStyle.Secondary),
      ),
    ],
  };
}

export function progressEmbed(progress: SetupProgress, title = 'Configuring your server') {
  return brandEmbed()
    .setTitle(title)
    .setDescription(SETUP_STEPS.map((step) => `• ${step.label} — ${stepIcon(progress.steps[step.id].status)}`).join('\n'));
}

export function reportEmbed(report: SetupReport) {
  const failed = report.failed.length > 0;
  const title = report.mode === 'preview' ? 'Setup Preview' : failed ? 'Setup Completed With Issues' : report.mode === 'repair' ? 'Repair Complete' : 'Setup Complete';
  const embed = brandEmbed().setTitle(title);
  const steps = SETUP_STEPS.map((step) => {
    const state = report.progress.steps[step.id];
    return `• ${step.label} — ${stepIcon(state.status)}${state.detail ? ` (${clip(state.detail, 120)})` : ''}`;
  }).join('\n');
  embed.setDescription(
    report.mode === 'preview'
      ? 'No changes were made. This is what Ocean would do.'
      : failed
        ? 'Some steps could not be completed. Fix the issues below and run the command again; it is safe to repeat.'
        : 'Your server is ready. Running the setup again is safe and only repairs what is missing.',
  );
  if (report.mode !== 'preview') embed.addFields({ name: 'Steps', value: clip(steps, 1024) });
  const list = (items: string[]) => clip([...new Set(items)].join(', ') || 'None', 1024);
  if (report.mode === 'preview') embed.addFields({ name: `Planned (${report.planned.length})`, value: clip(report.planned.join('\n') || 'Nothing to create.', 1024) });
  else embed.addFields({ name: `Created (${new Set(report.created).size})`, value: list(report.created) });
  embed.addFields({ name: `Reused (${new Set(report.reused).size})`, value: list(report.reused) });
  if (failed) embed.addFields({ name: 'Failed', value: clip(report.failed.map((f) => `• ${f}`).join('\n'), 1024) });
  if (report.warnings.length > 0) embed.addFields({ name: 'Warnings', value: clip(report.warnings.map((w) => `• ${w}`).join('\n'), 1024) });
  if (report.mode !== 'preview' && !failed) {
    embed.addFields({
      name: 'Next steps',
      value: [
        '• Move the Ocean role above the roles it should manage (Server Settings → Roles).',
        '• Assign staff roles: Management, A&R, Moderator, Support.',
        '• Review options with `/settings`; whitelist trusted bots with `/guard whitelist add`.',
      ].join('\n'),
    });
  }
  return embed;
}

/** Runs setup/repair while editing one progress message, then shows the report. */
export async function runSetupWithProgress(interaction: RepliableInteraction<'cached'>, app: App, mode: SetupMode): Promise<SetupReport | null> {
  if (app.setup.isRunning(interaction.guildId)) {
    await interaction.editReply({ embeds: [brandEmbed().setTitle('Setup Already Running').setDescription('Another setup is in progress for this server. Please wait for it to finish.')], components: [] });
    return null;
  }
  let lastEdit = 0;
  const report = await app.setup.run(interaction.guild, interaction.user.id, mode, async (progress) => {
    // Throttle edits: one per second is plenty and stays far from rate limits.
    if (Date.now() - lastEdit < 1_000) return;
    lastEdit = Date.now();
    await interaction.editReply({ embeds: [progressEmbed(progress)], components: [] }).catch(() => undefined);
  });
  await interaction.editReply({ embeds: [reportEmbed(report)], components: [] }).catch(() => undefined);
  if (mode !== 'preview') {
    await app.reporter
      .recordConfigChange(interaction.guild, interaction.user.id, `${mode === 'repair' ? 'Setup repair' : 'Automatic setup'} run: ${new Set(report.created).size} created, ${report.failed.length} failed`)
      .catch(() => undefined);
  }
  return report;
}

export const setupWizardHandler: ComponentHandler = {
  prefix: 'setup',
  async handle(interaction, app, [action, ownerId]) {
    if (!interaction.isButton() && !interaction.isStringSelectMenu()) return;
    if (interaction.user.id !== ownerId) return replyError(interaction, 'This setup panel belongs to someone else.');
    if (!canRunSetup(interaction.member)) return replyError(interaction, 'Only the server owner or an Administrator can run the setup.', 'Access Denied');

    switch (action) {
      case 'cancel':
        await interaction.update({ embeds: [brandEmbed().setTitle('Setup Cancelled').setDescription('No changes were made.')], components: [] });
        return;
      case 'back':
        await interaction.update(buildSetupIntro(interaction.user.id, app.setup.missingPermissions(interaction.guild)));
        return;
      case 'advanced':
        await interaction.update(buildAdvanced(interaction.user.id, await app.settings.get(interaction.guildId)));
        return;
      case 'modules': {
        if (!interaction.isStringSelectMenu()) return;
        const selected = new Set(interaction.values);
        const settings = await app.settings.update(interaction.guildId, (current) => {
          for (const key of INSTALLABLE) current.modules[key] = selected.has(key);
          return current;
        });
        await interaction.update(buildAdvanced(interaction.user.id, settings));
        return;
      }
      case 'start': {
        const missing = app.setup.missingPermissions(interaction.guild);
        if (missing.length > 0) return replyError(interaction, `Ocean is missing permissions: **${missing.join(', ')}**.`);
        await interaction.update({ embeds: [brandEmbed().setTitle('Configuring your server').setDescription('Starting…')], components: [] });
        await runSetupWithProgress(interaction, app, 'setup');
        return;
      }
      default:
        await interaction.followUp({ content: 'Unknown action.', flags: MessageFlags.Ephemeral }).catch(() => undefined);
    }
  },
};
