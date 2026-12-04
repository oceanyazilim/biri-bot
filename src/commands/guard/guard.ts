import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  InteractionContextType,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
} from 'discord.js';
import { buildRestorePrompt } from '../../components/guardRestore';
import { COLORS, MODE_LABELS, MODULE_INCIDENT_TITLES, MODULE_LABELS, SEVERITY_LABELS, type LogStructureKind, LOG_CATEGORY_NAME, LOG_CHANNEL_NAMES } from '../../config/constants';
import type { App } from '../../core/App';
import type { GuardConfigUpdate, ModuleConfigUpdate } from '../../database/repositories/types';
import { AUTOMOD_RULE_LABELS } from '../../modules/automod/AutoModService';
import { actionLabel, eventTypeLabel } from '../../modules/guard/GuardReporter';
import { previewRestore } from '../../modules/guard/recovery/RoleRestorer';
import { brandEmbed } from '../../modules/logging/embeds';
import { AUTOMOD_ACTIONS } from '../../modules/settings/schema';
import { customId, type SlashCommand } from '../../types/command';
import { GUARD_MODULES, isGuardModule, isProtectionMode, SEVERITIES, type Severity, type TrustedType } from '../../types/guard';
import { channelMention, clip, discordTimestamp, onOff, roleMention, userMention, yesNo } from '../../utils/format';
import { replyError, replySuccess } from '../../utils/interactions';
import { MODE_CHOICES, MODULE_CHOICES, modeLabel, requireAdministrator, requireGuardManager, requireOwner } from './shared';

type Handler = (interaction: ChatInputCommandInteraction<'cached'>, app: App) => Promise<void>;

const severityLabel = (value: string) => ((SEVERITIES as readonly string[]).includes(value) ? SEVERITY_LABELS[value as Severity] : value);
const kindName = (kind: LogStructureKind) => (kind === 'CATEGORY' ? LOG_CATEGORY_NAME : LOG_CHANNEL_NAMES[kind]);

const data = new SlashCommandBuilder()
  .setName('guard')
  .setDescription('Ocean Auto Guard server protection')
  .setContexts(InteractionContextType.Guild)
  .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
  .addSubcommand((sub) => sub.setName('setup').setDescription('Create the protected log channels and enable Auto Guard'))
  .addSubcommand((sub) => sub.setName('enable').setDescription('Enable Auto Guard'))
  .addSubcommand((sub) => sub.setName('disable').setDescription('Disable Auto Guard'))
  .addSubcommand((sub) => sub.setName('status').setDescription('Show the current protection status'))
  .addSubcommand((sub) =>
    sub
      .setName('logs')
      .setDescription('Show recent security events')
      .addIntegerOption((o) => o.setName('count').setDescription('Number of records (default 10)').setMinValue(1).setMaxValue(20))
      .addUserOption((o) => o.setName('user').setDescription('Only events caused by this member')),
  )
  .addSubcommand((sub) =>
    sub
      .setName('restore')
      .setDescription('Give back roles removed by Auto Guard')
      .addUserOption((o) => o.setName('user').setDescription('Member whose roles should be restored').setRequired(true)),
  )
  .addSubcommandGroup((group) =>
    group
      .setName('whitelist')
      .setDescription('Users, bots and roles exempt from automatic actions')
      .addSubcommand((sub) =>
        sub
          .setName('add')
          .setDescription('Exempt a user, bot or role')
          .addUserOption((o) => o.setName('user').setDescription('Trusted user or bot'))
          .addRoleOption((o) => o.setName('role').setDescription('Trusted role'))
          .addStringOption((o) => o.setName('note').setDescription('Why is this trusted? (optional)').setMaxLength(200)),
      )
      .addSubcommand((sub) =>
        sub
          .setName('remove')
          .setDescription('Remove a user, bot or role from the whitelist')
          .addUserOption((o) => o.setName('user').setDescription('User or bot'))
          .addRoleOption((o) => o.setName('role').setDescription('Role')),
      )
      .addSubcommand((sub) => sub.setName('list').setDescription('Show the whitelist')),
  )
  .addSubcommandGroup((group) =>
    group
      .setName('managers')
      .setDescription('Administrators allowed to change Auto Guard settings (server owner only)')
      .addSubcommand((sub) =>
        sub
          .setName('add')
          .setDescription('Allow an administrator to manage Auto Guard')
          .addUserOption((o) => o.setName('user').setDescription('Administrator').setRequired(true)),
      )
      .addSubcommand((sub) =>
        sub
          .setName('remove')
          .setDescription('Revoke Auto Guard management')
          .addUserOption((o) => o.setName('user').setDescription('Administrator').setRequired(true)),
      )
      .addSubcommand((sub) => sub.setName('list').setDescription('List Auto Guard managers')),
  )
  .addSubcommandGroup((group) =>
    group
      .setName('settings')
      .setDescription('Configure Auto Guard')
      .addSubcommand((sub) =>
        sub
          .setName('mode')
          .setDescription('Change the protection mode')
          .addStringOption((o) => o.setName('mode').setDescription('Protection mode').setRequired(true).addChoices(...MODE_CHOICES)),
      )
      .addSubcommand((sub) =>
        sub
          .setName('threshold')
          .setDescription("Change a module's detection thresholds")
          .addStringOption((o) => o.setName('module').setDescription('Protection module').setRequired(true).addChoices(...MODULE_CHOICES))
          .addIntegerOption((o) => o.setName('critical').setDescription('Actions that trigger an incident').setRequired(true).setMinValue(1).setMaxValue(100))
          .addIntegerOption((o) => o.setName('window').setDescription('Detection window in seconds').setMinValue(1).setMaxValue(3600))
          .addIntegerOption((o) => o.setName('warning').setDescription('Warning threshold (0 = off, below critical)').setMinValue(0).setMaxValue(99)),
      )
      .addSubcommand((sub) =>
        sub
          .setName('module')
          .setDescription('Configure a protection module')
          .addStringOption((o) => o.setName('module').setDescription('Protection module').setRequired(true).addChoices(...MODULE_CHOICES))
          .addBooleanOption((o) => o.setName('enabled').setDescription('Is the module enabled?'))
          .addBooleanOption((o) => o.setName('remove-roles').setDescription('Remove roles in Active mode when the threshold is exceeded?'))
          .addStringOption((o) =>
            o.setName('severity').setDescription('Risk level when the threshold is exceeded').addChoices({ name: 'High', value: 'HIGH' }, { name: 'Critical', value: 'CRITICAL' }),
          ),
      )
      .addSubcommand((sub) =>
        sub
          .setName('notifications')
          .setDescription('Notifications, incident cooldown and record retention')
          .addRoleOption((o) => o.setName('alert-role').setDescription('Add or remove a role mentioned in critical alerts'))
          .addBooleanOption((o) => o.setName('notify-owner').setDescription('Notify the server owner about critical incidents?'))
          .addIntegerOption((o) => o.setName('incident-cooldown').setDescription('Seconds before a new incident is opened for the same member').setMinValue(30).setMaxValue(3600))
          .addIntegerOption((o) => o.setName('retention-days').setDescription('Days security records are kept').setMinValue(7).setMaxValue(365)),
      )
      .addSubcommand((sub) =>
        sub
          .setName('automod')
          .setDescription('Message protection: spam, mentions, links and join raids')
          .addBooleanOption((o) => o.setName('enabled').setDescription('Enable message protection'))
          .addStringOption((o) =>
            o
              .setName('action')
              .setDescription('What happens when a rule is triggered')
              .addChoices({ name: 'Log only (default)', value: 'LOG' }, { name: 'Delete the message', value: 'DELETE' }, { name: 'Delete and time out', value: 'TIMEOUT' }),
          )
          .addIntegerOption((o) => o.setName('mention-limit').setDescription('Mentions per message (0 = off)').setMinValue(0).setMaxValue(50))
          .addIntegerOption((o) => o.setName('spam-messages').setDescription('Messages within the spam window (0 = off)').setMinValue(0).setMaxValue(50))
          .addIntegerOption((o) => o.setName('duplicate-limit').setDescription('Identical messages in a row (0 = off)').setMinValue(0).setMaxValue(20))
          .addBooleanOption((o) => o.setName('block-invites').setDescription('Flag server invite links'))
          .addBooleanOption((o) => o.setName('block-malicious-links').setDescription('Flag phishing and look-alike links'))
          .addIntegerOption((o) => o.setName('raid-joins').setDescription('Joins within the raid window that raise an alert (0 = off)').setMinValue(0).setMaxValue(500))
          .addRoleOption((o) => o.setName('trusted-role').setDescription('Add or remove a role exempt from message protection')),
      ),
  );

const handlers: Record<string, Handler> = {
  async setup(interaction, app) {
    if (!(await requireGuardManager(interaction, app))) return;
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const { logs, warnings } = await app.guard.setup(interaction.guild, interaction.user.id);
    const settings = await app.guardConfig.get(interaction.guildId);
    const guardLog = await app.logChannels.getChannelId(interaction.guildId, 'GUARD');
    const created = [...new Set(logs.created.map(kindName))];
    const reused = [...new Set(logs.reused.map(kindName))];
    const embed = brandEmbed(COLORS.primary)
      .setTitle('Auto Guard Setup Complete')
      .setDescription(
        'Server security is being monitored. Log channels are visible to staff and Ocean only.' +
          (settings.mode === 'ACTIVE' ? '' : '\nEnable automatic role removal deliberately with `/guard settings mode mode:Active`.'),
      )
      .addFields(
        { name: 'Mode', value: MODE_LABELS[settings.mode], inline: true },
        { name: 'Active modules', value: String(GUARD_MODULES.filter((m) => settings.modules[m].enabled).length), inline: true },
        { name: 'Reports', value: guardLog ? channelMention(guardLog) : '—', inline: true },
        { name: 'Created', value: created.join('\n') || 'Nothing (existing channels reused)', inline: true },
        { name: 'Reused', value: reused.join('\n') || 'None', inline: true },
      );
    if (logs.failed.length > 0) embed.addFields({ name: 'Could not create', value: logs.failed.map((f) => `${kindName(f.kind)}: ${f.reason}`).join('\n') });
    if (warnings.length > 0) embed.addFields({ name: 'Warnings', value: clip(warnings.map((w) => `• ${w}`).join('\n')) });
    await app.reporter.recordConfigChange(interaction.guild, interaction.user.id, 'Auto Guard set up and enabled');
    await interaction.editReply({ embeds: [embed] });
  },

  async enable(interaction, app) {
    if (!(await requireGuardManager(interaction, app))) return;
    if (!(await app.logChannels.getChannelId(interaction.guildId, 'GUARD'))) return replyError(interaction, 'Auto Guard is not set up yet. Run `/guard setup` or `/auto-setup` first.');
    const current = await app.guardConfig.get(interaction.guildId);
    if (current.enabled) return replyError(interaction, 'Auto Guard is already enabled.');
    const settings = await app.guardConfig.update(interaction.guildId, { enabled: true, activatedById: interaction.user.id, activatedAt: new Date() });
    await app.settings.setModule(interaction.guildId, 'guard', true);
    await app.reporter.recordConfigChange(interaction.guild, interaction.user.id, 'Auto Guard enabled');
    await replySuccess(interaction, `Auto Guard is enabled. Protection mode: **${modeLabel(settings.mode)}**`, 'Auto Guard Enabled');
  },

  async disable(interaction, app) {
    if (!(await requireGuardManager(interaction, app))) return;
    const current = await app.guardConfig.get(interaction.guildId);
    if (!current.enabled) return replyError(interaction, 'Auto Guard is already disabled.');
    await app.guardConfig.update(interaction.guildId, { enabled: false });
    await app.settings.setModule(interaction.guildId, 'guard', false);
    await app.reporter.recordConfigChange(interaction.guild, interaction.user.id, 'Auto Guard disabled');
    await replySuccess(interaction, 'Auto Guard is disabled. Security events are no longer monitored.', 'Auto Guard Disabled');
  },

  async status(interaction, app) {
    if (!(await requireAdministrator(interaction))) return;
    const guild = interaction.guild;
    const settings = await app.guardConfig.get(guild.id);
    const automod = (await app.settings.get(guild.id)).automod;
    const [incidents, trusted, managers] = await Promise.all([app.repos.guard.listIncidents(guild.id, 1), app.trust.list(guild.id), app.trust.managers(guild.id)]);
    const last = incidents[0];
    const moduleLines = GUARD_MODULES.map((module) => {
      const m = settings.modules[module];
      return `${m.enabled ? 'On ' : 'Off'} · **${MODULE_LABELS[module]}** — ${m.warnThreshold > 0 ? `${m.warnThreshold}/` : ''}${m.threshold} in ${m.windowSec}s${m.autoStrip ? ' · removes roles' : ''}`;
    });
    const embed = brandEmbed(COLORS.primary)
      .setTitle(`Auto Guard — ${settings.enabled ? 'Protection Enabled' : 'Protection Disabled'}`)
      .setDescription(settings.enabled ? 'Server security is being monitored.' : 'Auto Guard is disabled. Enable it with `/guard enable`.')
      .addFields(
        { name: 'Mode', value: MODE_LABELS[settings.mode], inline: true },
        { name: 'Incident cooldown', value: `${settings.incidentCooldownSec}s`, inline: true },
        { name: 'Retention', value: `${settings.logRetentionDays} days`, inline: true },
        {
          name: 'Last incident',
          value: last
            ? `${isGuardModule(last.module) ? MODULE_INCIDENT_TITLES[last.module] : last.module} — ${userMention(last.executorId)} ${discordTimestamp(last.createdAt, 'R')}`
            : 'No suspicious activity recorded.',
        },
        { name: 'Modules (warning/critical)', value: moduleLines.join('\n') },
        {
          name: 'Message protection',
          value:
            `${onOff(automod.enabled)} · action: ${automod.action.toLowerCase()} · mentions ${automod.mentionLimit || 'off'} · spam ${automod.spamMessages || 'off'}/${automod.spamWindowSec}s · ` +
            `duplicates ${automod.duplicateLimit || 'off'} · invites ${yesNo(automod.blockInvites)} · links ${yesNo(automod.blockMaliciousLinks)} · raid ${automod.raidJoins || 'off'}/${automod.raidWindowSec}s`,
        },
        { name: 'Notifications', value: `Owner: ${yesNo(settings.notifyOwner)}\nRoles: ${settings.notifyRoleIds.map(roleMention).join(', ') || 'None'}`, inline: true },
        { name: 'Whitelist', value: `${trusted.length} entries\n${managers.length} managers`, inline: true },
      );
    const warnings = app.guard.diagnose(guild);
    if (warnings.length > 0) embed.addFields({ name: 'Warnings', value: clip(warnings.map((w) => `• ${w}`).join('\n')) });
    await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  },

  async logs(interaction, app) {
    if (!(await requireAdministrator(interaction))) return;
    const limit = interaction.options.getInteger('count') ?? 10;
    const user = interaction.options.getUser('user');
    const [incidents, events] = await Promise.all([
      app.repos.guard.listIncidents(interaction.guildId, limit, user?.id),
      user ? Promise.resolve([]) : app.repos.guard.listEvents(interaction.guildId, limit),
    ]);
    const incidentLines = incidents.map(
      (incident) =>
        `**${isGuardModule(incident.module) ? MODULE_INCIDENT_TITLES[incident.module] : incident.module}** — ${userMention(incident.executorId)}\n` +
        `  ${severityLabel(incident.severity)} · ${actionLabel(incident.actionTaken)} · ${incident.eventCount} actions · ${discordTimestamp(incident.createdAt, 'R')}` +
        `${incident.restoredAt ? ' · restored' : ''}\n  \`${incident.id}\``,
    );
    const eventLines = events.map((event) => {
      const label = event.module === 'AUTOMOD' && event.eventType in AUTOMOD_RULE_LABELS ? AUTOMOD_RULE_LABELS[event.eventType as keyof typeof AUTOMOD_RULE_LABELS] : eventTypeLabel(event.eventType);
      return `${severityLabel(event.severity)} · ${label} — ${event.executorId ? userMention(event.executorId) : 'unverified'} ${discordTimestamp(event.occurredAt, 'R')}`;
    });
    const embed = brandEmbed().setTitle('Auto Guard — Recent Events').addFields({ name: `Incidents (${incidents.length})`, value: clip(incidentLines.join('\n') || 'No incidents recorded.') });
    if (!user) embed.addFields({ name: `Recent records (${events.length})`, value: clip(eventLines.join('\n') || 'No records.') });
    await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  },

  async restore(interaction, app) {
    if (!(await requireGuardManager(interaction, app))) return;
    const user = interaction.options.getUser('user', true);
    const incident = await app.repos.guard.findRestorableIncident(interaction.guildId, user.id);
    if (!incident) return replyError(interaction, `No saved roles can be restored for ${userMention(user.id)}.`);
    const member = await interaction.guild.members.fetch(user.id).catch(() => null);
    if (!member) return replyError(interaction, `${userMention(user.id)} is not in the server, so roles cannot be restored.`);
    await interaction.reply({ ...buildRestorePrompt(incident, previewRestore(interaction.guild, member, incident), interaction.user.id, user.id), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  },

  async 'whitelist:add'(interaction, app) {
    if (!(await requireGuardManager(interaction, app))) return;
    const user = interaction.options.getUser('user');
    const role = interaction.options.getRole('role');
    const note = interaction.options.getString('note');
    if ((user ? 1 : 0) + (role ? 1 : 0) !== 1) return replyError(interaction, 'Choose either a user **or** a role (not both).');
    const isOwner = interaction.user.id === interaction.guild.ownerId;
    let targetId: string;
    let type: TrustedType;
    let label: string;
    if (user) {
      // Self-exemption would let a compromised administrator act without consequences.
      if (!isOwner && user.id === interaction.user.id) return replyError(interaction, 'You cannot whitelist yourself. Only the server owner can do that.');
      if (user.id === interaction.client.user.id) return replyError(interaction, 'Ocean already exempts its own actions.');
      targetId = user.id;
      type = user.bot ? 'BOT' : 'USER';
      label = `${user.bot ? 'Bot' : 'User'} ${userMention(user.id)}`;
    } else {
      const chosen = role!;
      if (chosen.id === interaction.guildId) return replyError(interaction, '@everyone cannot be whitelisted.');
      if (!isOwner && interaction.member.roles.cache.has(chosen.id)) return replyError(interaction, 'You cannot whitelist a role you have. Only the server owner can do that.');
      targetId = chosen.id;
      type = 'ROLE';
      label = `Role ${roleMention(chosen.id)}`;
    }
    if (!(await app.trust.add(interaction.guildId, targetId, type, interaction.user.id, note))) return replyError(interaction, `${label} is already whitelisted.`);
    await app.reporter.recordConfigChange(interaction.guild, interaction.user.id, `Whitelisted: ${label}`, { targetId, type });
    await replySuccess(interaction, `${label} was whitelisted.\nTheir significant actions are still recorded, but no automatic action is taken.`, 'Whitelist Updated');
  },

  async 'whitelist:remove'(interaction, app) {
    if (!(await requireGuardManager(interaction, app))) return;
    const user = interaction.options.getUser('user');
    const role = interaction.options.getRole('role');
    if ((user ? 1 : 0) + (role ? 1 : 0) !== 1) return replyError(interaction, 'Choose either a user **or** a role.');
    const targetId = (user?.id ?? role?.id)!;
    const label = user ? userMention(user.id) : roleMention(targetId);
    if (!(await app.trust.remove(interaction.guildId, targetId))) return replyError(interaction, `${label} is not whitelisted.`);
    await app.reporter.recordConfigChange(interaction.guild, interaction.user.id, `Removed from whitelist: ${label}`, { targetId });
    await replySuccess(interaction, `${label} was removed from the whitelist.`, 'Whitelist Updated');
  },

  async 'whitelist:list'(interaction, app) {
    if (!(await requireAdministrator(interaction))) return;
    const [rows, managers] = await Promise.all([app.trust.list(interaction.guildId), app.trust.managers(interaction.guildId)]);
    const line = (row: (typeof rows)[number]) =>
      `${row.type === 'ROLE' ? roleMention(row.targetId) : userMention(row.targetId)} — added by ${userMention(row.addedById)} ${discordTimestamp(row.createdAt, 'R')}${row.note ? `\n  ↳ ${row.note}` : ''}`;
    const section = (type: string) => rows.filter((row) => row.type === type).map(line).join('\n') || 'None';
    const embed = brandEmbed()
      .setTitle('Auto Guard — Whitelist')
      .setDescription(`The server owner (${userMention(interaction.guild.ownerId)}) is always exempt.`)
      .addFields(
        { name: 'Users', value: clip(section('USER')) },
        { name: 'Bots', value: clip(section('BOT')) },
        { name: 'Roles', value: clip(section('ROLE')) },
        { name: 'Managers', value: clip(managers.map((m) => userMention(m.userId)).join(', ') || 'None (server owner only)') },
      );
    await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  },

  async 'managers:list'(interaction, app) {
    if (!(await requireAdministrator(interaction))) return;
    const managers = await app.trust.managers(interaction.guildId);
    const embed = brandEmbed()
      .setTitle('Auto Guard Managers')
      .setDescription(`${userMention(interaction.guild.ownerId)} (server owner)\n${managers.map((m) => `• ${userMention(m.userId)}`).join('\n')}`);
    await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  },

  async 'managers:add'(interaction, app) {
    if (!(await requireOwner(interaction))) return;
    const user = interaction.options.getUser('user', true);
    if (user.bot) return replyError(interaction, 'Bots cannot be Auto Guard managers.');
    if (user.id === interaction.guild.ownerId) return replyError(interaction, 'The server owner already has full access.');
    const member = await interaction.guild.members.fetch(user.id).catch(() => null);
    if (!member?.permissions.has(PermissionFlagsBits.Administrator)) return replyError(interaction, 'Auto Guard managers must have the **Administrator** permission.');
    if (!(await app.trust.addManager(interaction.guildId, user.id, interaction.user.id))) return replyError(interaction, `${userMention(user.id)} is already a manager.`);
    await app.reporter.recordConfigChange(interaction.guild, interaction.user.id, `Auto Guard manager added: ${userMention(user.id)}`);
    await replySuccess(interaction, `${userMention(user.id)} can now manage Auto Guard.`, 'Manager Added');
  },

  async 'managers:remove'(interaction, app) {
    if (!(await requireOwner(interaction))) return;
    const user = interaction.options.getUser('user', true);
    if (!(await app.trust.removeManager(interaction.guildId, user.id))) return replyError(interaction, `${userMention(user.id)} is not a manager.`);
    await app.reporter.recordConfigChange(interaction.guild, interaction.user.id, `Auto Guard manager removed: ${userMention(user.id)}`);
    await replySuccess(interaction, `${userMention(user.id)} is no longer an Auto Guard manager.`, 'Manager Removed');
  },

  async 'settings:mode'(interaction, app) {
    if (!(await requireGuardManager(interaction, app))) return;
    const mode = interaction.options.getString('mode', true);
    if (!isProtectionMode(mode)) return replyError(interaction, 'Invalid mode.');
    const current = await app.guardConfig.get(interaction.guildId);
    if (current.mode === mode) return replyError(interaction, `The protection mode is already **${modeLabel(mode)}**.`);
    if (mode === 'ACTIVE') {
      // Active protection is deliberate: require an explicit confirmation click.
      const warnings = app.guard.diagnose(interaction.guild);
      const embed = brandEmbed(COLORS.warning)
        .setTitle('Confirm Active Protection')
        .setDescription(
          'In Active mode, when a verified member who is not whitelisted exceeds a critical threshold, Ocean **removes every role it can manage from them**.\n\n' +
            '• The server owner and whitelisted members are never sanctioned.\n' +
            '• Nothing is done when the responsible member cannot be verified.\n' +
            '• Removed roles are saved and can be restored with `/guard restore`.' +
            (warnings.length > 0 ? `\n\n**Warnings**\n${warnings.map((w) => `• ${w}`).join('\n')}` : ''),
        );
      const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(customId('gm', 'confirm', interaction.user.id)).setLabel('Enable Active Mode').setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId(customId('gm', 'cancel', interaction.user.id)).setLabel('Cancel').setStyle(ButtonStyle.Secondary),
      );
      await interaction.reply({ embeds: [embed], components: [row], flags: MessageFlags.Ephemeral });
      return;
    }
    await app.guardConfig.update(interaction.guildId, { mode });
    await app.reporter.recordConfigChange(interaction.guild, interaction.user.id, `Protection mode **${modeLabel(current.mode)}** → **${modeLabel(mode)}**`);
    await replySuccess(interaction, `Protection mode set to **${modeLabel(mode)}**.`, 'Mode Changed');
  },

  async 'settings:threshold'(interaction, app) {
    if (!(await requireGuardManager(interaction, app))) return;
    const module = interaction.options.getString('module', true);
    if (!isGuardModule(module)) return replyError(interaction, 'Invalid module.');
    const current = (await app.guardConfig.get(interaction.guildId)).modules[module];
    const threshold = interaction.options.getInteger('critical', true);
    const windowSec = interaction.options.getInteger('window') ?? current.windowSec;
    let warnThreshold = interaction.options.getInteger('warning') ?? current.warnThreshold;
    if (warnThreshold >= threshold) {
      if (interaction.options.getInteger('warning') !== null) return replyError(interaction, 'The warning threshold must be below the critical threshold.');
      warnThreshold = 0;
    }
    const updated = await app.guardConfig.updateModule(interaction.guildId, module, { threshold, windowSec, warnThreshold });
    const summary = `**${MODULE_LABELS[module]}**: warning ${updated.warnThreshold || 'off'}, critical ${updated.threshold} actions in ${updated.windowSec}s`;
    await app.reporter.recordConfigChange(interaction.guild, interaction.user.id, `Threshold changed — ${summary}`);
    await replySuccess(interaction, summary, 'Threshold Updated');
  },

  async 'settings:module'(interaction, app) {
    if (!(await requireGuardManager(interaction, app))) return;
    const module = interaction.options.getString('module', true);
    if (!isGuardModule(module)) return replyError(interaction, 'Invalid module.');
    const update: ModuleConfigUpdate = {};
    const enabled = interaction.options.getBoolean('enabled');
    const autoStrip = interaction.options.getBoolean('remove-roles');
    const severity = interaction.options.getString('severity');
    if (enabled !== null) update.enabled = enabled;
    if (autoStrip !== null) update.autoStrip = autoStrip;
    if (severity === 'HIGH' || severity === 'CRITICAL') update.severity = severity;
    if (Object.keys(update).length === 0) return replyError(interaction, 'Choose at least one setting to change.');
    const updated = await app.guardConfig.updateModule(interaction.guildId, module, update);
    const summary = `**${MODULE_LABELS[module]}** — ${onOff(updated.enabled)} · Remove roles: ${yesNo(updated.autoStrip)} · Severity: ${SEVERITY_LABELS[updated.severity]}`;
    await app.reporter.recordConfigChange(interaction.guild, interaction.user.id, `Module changed — ${summary}`);
    await replySuccess(interaction, summary, 'Module Updated');
  },

  async 'settings:notifications'(interaction, app) {
    if (!(await requireGuardManager(interaction, app))) return;
    const current = await app.guardConfig.get(interaction.guildId);
    const update: GuardConfigUpdate = {};
    const changes: string[] = [];
    const role = interaction.options.getRole('alert-role');
    if (role) {
      const roles = new Set(current.notifyRoleIds);
      if (roles.has(role.id)) {
        roles.delete(role.id);
        changes.push(`Alert role removed: ${roleMention(role.id)}`);
      } else {
        if (roles.size >= 5) return replyError(interaction, 'At most 5 alert roles can be added.');
        roles.add(role.id);
        changes.push(`Alert role added: ${roleMention(role.id)}`);
      }
      update.notifyRoleIds = [...roles].join(',');
    }
    const notifyOwner = interaction.options.getBoolean('notify-owner');
    if (notifyOwner !== null) {
      update.notifyOwner = notifyOwner;
      changes.push(`Notify owner: ${yesNo(notifyOwner)}`);
    }
    const cooldown = interaction.options.getInteger('incident-cooldown');
    if (cooldown !== null) {
      update.incidentCooldownSec = cooldown;
      changes.push(`Incident cooldown: ${cooldown}s`);
    }
    const retention = interaction.options.getInteger('retention-days');
    if (retention !== null) {
      update.logRetentionDays = retention;
      changes.push(`Retention: ${retention} days`);
    }
    if (changes.length === 0) return replyError(interaction, 'Choose at least one setting to change.');
    await app.guardConfig.update(interaction.guildId, update);
    await app.reporter.recordConfigChange(interaction.guild, interaction.user.id, changes.join(' · '));
    await replySuccess(interaction, changes.join('\n'), 'Auto Guard Settings Updated');
  },

  async 'settings:automod'(interaction, app) {
    if (!(await requireGuardManager(interaction, app))) return;
    const o = interaction.options;
    const current = (await app.settings.get(interaction.guildId)).automod;
    const next = { ...current };
    const changes: string[] = [];
    const bool = (name: string, key: 'enabled' | 'blockInvites' | 'blockMaliciousLinks', label: string) => {
      const value = o.getBoolean(name);
      if (value !== null) {
        next[key] = value;
        changes.push(`${label}: ${yesNo(value)}`);
      }
    };
    const int = (name: string, key: 'mentionLimit' | 'spamMessages' | 'duplicateLimit' | 'raidJoins', label: string) => {
      const value = o.getInteger(name);
      if (value !== null) {
        next[key] = value;
        changes.push(`${label}: ${value || 'off'}`);
      }
    };
    bool('enabled', 'enabled', 'Message protection');
    bool('block-invites', 'blockInvites', 'Flag invites');
    bool('block-malicious-links', 'blockMaliciousLinks', 'Flag suspicious links');
    int('mention-limit', 'mentionLimit', 'Mention limit');
    int('spam-messages', 'spamMessages', 'Spam messages');
    int('duplicate-limit', 'duplicateLimit', 'Duplicate limit');
    int('raid-joins', 'raidJoins', 'Raid joins');
    const action = o.getString('action');
    if (action && (AUTOMOD_ACTIONS as readonly string[]).includes(action)) {
      next.action = action as (typeof AUTOMOD_ACTIONS)[number];
      changes.push(`Action: ${action.toLowerCase()}`);
    }
    const role = o.getRole('trusted-role');
    if (role) {
      const roles = new Set(next.trustedRoleIds);
      if (roles.has(role.id)) roles.delete(role.id);
      else roles.add(role.id);
      next.trustedRoleIds = [...roles];
      changes.push(`Trusted role ${roles.has(role.id) ? 'added' : 'removed'}: ${roleMention(role.id)}`);
    }
    if (changes.length === 0) return replyError(interaction, 'Choose at least one setting to change.');
    await app.settings.set(interaction.guildId, 'automod', next);
    await app.reporter.recordConfigChange(interaction.guild, interaction.user.id, `Message protection — ${changes.join(' · ')}`);
    await replySuccess(interaction, changes.join('\n'), 'Message Protection Updated');
  },
};

const command: SlashCommand = {
  category: 'guard',
  audience: 'owner',
  data,
  async execute(interaction, app) {
    const group = interaction.options.getSubcommandGroup(false);
    const sub = interaction.options.getSubcommand();
    const handler = handlers[group ? `${group}:${sub}` : sub];
    if (!handler) return replyError(interaction, 'Unknown subcommand.');
    await handler(interaction, app);
  },
};

export default command;
