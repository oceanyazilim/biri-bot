import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelSelectMenuBuilder,
  ChannelType,
  MessageFlags,
  ModalBuilder,
  RoleSelectMenuBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ChatInputCommandInteraction,
} from 'discord.js';
import type { LogStructureKind } from '../config/constants';
import type { App } from '../core/App';
import { OCEAN_ROLES, roleKey } from '../core/permissions/access';
import type { ResourceType } from '../database/repositories/oceanTypes';
import { brandEmbed, parseHexColor } from '../modules/logging/embeds';
import { SettingsValidationError } from '../modules/settings/SettingsService';
import { AUTOMOD_ACTIONS, getPath, MODULE_KEYS, MODULE_LABELS, TICKET_ARCHIVE_MODES, type GuildSettingsData } from '../modules/settings/schema';
import { LAYOUT_ROLES } from '../modules/setup/layout';
import { customId, type ComponentHandler, type ComponentInteraction } from '../types/command';
import { clip } from '../utils/format';
import { replyError } from '../utils/interactions';

type FieldType = 'boolean' | 'integer' | 'text' | 'longtext' | 'color' | 'url' | 'select' | 'channel' | 'category' | 'voice' | 'role';
type Store = { kind: 'settings' } | { kind: 'resource'; key: string; type: ResourceType; logKinds?: LogStructureKind[] } | { kind: 'voice'; field: VoiceField };
type VoiceField = 'emptyDeleteDelaySec' | 'ownerGraceSec' | 'maxRoomsPerMember' | 'defaultUserLimit';

interface FieldSpec {
  label: string;
  type: FieldType;
  /** Settings path (settings store) or a descriptive id. */
  path: string;
  store?: Store;
  min?: number;
  max?: number;
  maxLength?: number;
  options?: readonly string[];
  nullable?: boolean;
}

interface SectionSpec {
  id: string;
  label: string;
  description: string;
  fields: FieldSpec[];
}

const toggle = (path: string, label: string): FieldSpec => ({ path, label, type: 'boolean' });
const int = (path: string, label: string, min: number, max: number): FieldSpec => ({ path, label, type: 'integer', min, max });
const text = (path: string, label: string, maxLength: number, type: FieldType = 'text'): FieldSpec => ({ path, label, type, maxLength });
const channel = (key: string, label: string, type: FieldType = 'channel', logKinds?: LogStructureKind[]): FieldSpec => ({
  path: key,
  label,
  type,
  store: { kind: 'resource', key, type: type === 'category' ? 'CATEGORY' : type === 'voice' ? 'VOICE' : 'TEXT', ...(logKinds ? { logKinds } : {}) },
});
const voice = (field: VoiceField, label: string, min: number, max: number): FieldSpec => ({ path: `voiceConfig.${field}`, label, type: 'integer', min, max, store: { kind: 'voice', field } });

export const SETTINGS_SECTIONS: readonly SectionSpec[] = [
  {
    id: 'general',
    label: 'General Settings',
    description: 'Enable or disable modules and set the default embed colour.',
    fields: [text('general.embedColor', 'Embed colour', 7, 'color'), ...MODULE_KEYS.map((key) => toggle(`modules.${key}`, `${MODULE_LABELS[key]} module`))],
  },
  {
    id: 'tickets',
    label: 'Ticket System',
    description: 'Demo submission tickets: limits, naming, access and messages.',
    fields: [
      toggle('modules.tickets', 'Ticket system enabled'),
      int('tickets.maxActivePerUser', 'Active tickets per member', 1, 10),
      int('tickets.cooldownSec', 'Cooldown between tickets (seconds)', 0, 86_400),
      text('tickets.namePattern', 'Channel name pattern ({number})', 60),
      int('tickets.numberPadding', 'Ticket number digits', 1, 8),
      { path: 'tickets.archiveMode', label: 'When closed', type: 'select', options: TICKET_ARCHIVE_MODES },
      toggle('tickets.supportAccess', 'Support role can access tickets'),
      toggle('tickets.moderatorAccess', 'Moderator role can access tickets'),
      toggle('tickets.ownerCanAddMembers', 'Owners can add collaborators'),
      toggle('tickets.detailsForm', 'Show the Demo Details button'),
      toggle('tickets.notifyOwnerOnClose', 'Notify the owner when closed'),
      int('tickets.transcriptRetentionDays', 'Transcript retention (days, 0 = forever)', 0, 3650),
      text('tickets.panel.title', 'Panel title', 256),
      text('tickets.panel.description', 'Panel description', 4000, 'longtext'),
      text('tickets.panel.footer', 'Panel footer', 2048),
      text('tickets.panel.buttonLabel', 'Panel button label', 80),
      text('tickets.panel.buttonEmoji', 'Panel button emoji', 32),
      text('tickets.panel.color', 'Panel colour', 7, 'color'),
      text('tickets.welcome.title', 'Ticket welcome title', 256),
      text('tickets.welcome.description', 'Ticket welcome description', 4000, 'longtext'),
      channel('channel:tickets', 'Submission panel channel'),
      channel('category:tickets', 'Category for new tickets', 'category'),
      channel('category:ticket-archive', 'Archive category', 'category'),
    ],
  },
  {
    id: 'demoReview',
    label: 'Demo Review',
    description: 'A&R review queue.',
    fields: [toggle('modules.demoReview', 'Demo review enabled'), toggle('demoReview.mentionReviewers', 'Mention the A&R role for new demos'), channel('channel:demo-review', 'Review channel')],
  },
  {
    id: 'welcome',
    label: 'Welcome System',
    description: 'Welcome and leave messages, automatic Member role.',
    fields: [
      toggle('modules.welcome', 'Welcome messages enabled'),
      text('welcome.title', 'Welcome title', 256),
      text('welcome.description', 'Welcome message', 4000, 'longtext'),
      text('welcome.color', 'Embed colour', 7, 'color'),
      toggle('welcome.showAvatar', 'Show member avatar'),
      { ...text('welcome.bannerUrl', 'Banner image URL (HTTPS)', 500, 'url'), nullable: true },
      toggle('welcome.autoRole', 'Assign the Member role automatically'),
      toggle('welcome.leaveMessages', 'Leave messages'),
      text('welcome.leaveMessage', 'Leave message', 2000, 'longtext'),
      toggle('welcome.dmNewMembers', 'Also send the welcome by DM'),
      channel('channel:welcome', 'Welcome channel'),
    ],
  },
  {
    id: 'statistics',
    label: 'Server Statistics',
    description: 'Live member counters in channel names.',
    fields: [
      toggle('modules.statistics', 'Statistics enabled'),
      text('statistics.allMembersName', 'All members name ({count})', 90),
      text('statistics.membersName', 'Members name ({count})', 90),
      text('statistics.botsName', 'Bots name ({count})', 90),
      int('statistics.reconcileMinutes', 'Reconciliation interval (minutes)', 10, 1440),
    ],
  },
  {
    id: 'voice',
    label: 'Voice Channels',
    description: 'Temporary voice channels.',
    fields: [
      toggle('modules.voice', 'Temporary voice channels enabled'),
      text('voice.nameTemplate', 'Channel name template ({username})', 90),
      voice('emptyDeleteDelaySec', 'Delete empty channels after (seconds)', 0, 300),
      voice('ownerGraceSec', 'Ownership grace period (seconds)', 0, 600),
      voice('maxRoomsPerMember', 'Channels per member', 1, 5),
      voice('defaultUserLimit', 'Default user limit (0 = unlimited)', 0, 99),
      channel('channel:voice-creator', 'Create Channel', 'voice'),
    ],
  },
  {
    id: 'moderation',
    label: 'Moderation',
    description: 'Moderation commands and confirmations.',
    fields: [toggle('modules.moderation', 'Moderation enabled'), toggle('moderation.dmOnAction', 'DM members about actions'), toggle('moderation.confirmBans', 'Confirm bans before applying')],
  },
  {
    id: 'guard',
    label: 'Auto Guard',
    description: 'Message protection thresholds. Anti-nuke settings live in /guard settings.',
    fields: [
      toggle('modules.guard', 'Auto Guard module enabled'),
      toggle('automod.enabled', 'Message protection'),
      { path: 'automod.action', label: 'Action', type: 'select', options: AUTOMOD_ACTIONS },
      int('automod.timeoutSec', 'Timeout length (seconds)', 60, 86_400),
      int('automod.mentionLimit', 'Mentions per message (0 = off)', 0, 50),
      int('automod.spamMessages', 'Spam messages (0 = off)', 0, 50),
      int('automod.spamWindowSec', 'Spam window (seconds)', 2, 60),
      int('automod.duplicateLimit', 'Repeated messages (0 = off)', 0, 20),
      int('automod.duplicateWindowSec', 'Repeat window (seconds)', 5, 600),
      toggle('automod.blockInvites', 'Flag invite links'),
      toggle('automod.blockMaliciousLinks', 'Flag suspicious links'),
      int('automod.raidJoins', 'Join raid threshold (0 = off)', 0, 500),
      int('automod.raidWindowSec', 'Join raid window (seconds)', 5, 600),
    ],
  },
  {
    id: 'giveaways',
    label: 'Giveaways',
    description: 'Free-entry community giveaways.',
    fields: [toggle('modules.giveaways', 'Giveaways enabled'), channel('channel:giveaways', 'Giveaway channel')],
  },
  {
    id: 'boosts',
    label: 'Boost Messages',
    description: 'Thank-you messages for server boosts.',
    fields: [
      toggle('modules.boosts', 'Boost messages enabled'),
      text('boosts.title', 'Title', 256),
      text('boosts.description', 'Message', 4000, 'longtext'),
      text('boosts.color', 'Embed colour', 7, 'color'),
      { path: 'boosts.boosterRoleId', label: 'Booster role', type: 'role', nullable: true },
      channel('channel:boosts', 'Boost channel'),
    ],
  },
  {
    id: 'logging',
    label: 'Logging',
    description: 'Log destinations and retention.',
    fields: [
      toggle('modules.logging', 'Logging enabled'),
      int('logging.commandAuditRetentionDays', 'Command audit retention (days)', 7, 3650),
      channel('channel:ticket-logs', 'Ticket logs', 'channel', ['TICKET']),
      channel('channel:moderation-logs', 'Moderation logs', 'channel', ['MODERATION', 'MEMBER', 'GUARD']),
      channel('channel:server-logs', 'Server logs', 'channel', ['GENERAL', 'CHANNEL', 'ROLE', 'WEBHOOK', 'VOICE', 'MESSAGE']),
      channel('channel:bot-logs', 'Bot logs', 'channel', ['SYSTEM']),
    ],
  },
  {
    id: 'permissions',
    label: 'Permissions',
    description: 'Which roles Ocean treats as staff and community roles.',
    fields: OCEAN_ROLES.map((role) => ({
      path: roleKey(role),
      label: `${LAYOUT_ROLES.find((r) => r.role === role)?.name ?? role} role`,
      type: 'role' as const,
      store: { kind: 'resource' as const, key: roleKey(role), type: 'ROLE' as const },
    })),
  },
];

const sectionById = (id: string) => SETTINGS_SECTIONS.find((section) => section.id === id);

async function displayValue(app: App, guildId: string, settings: GuildSettingsData, field: FieldSpec): Promise<string> {
  const store = field.store ?? { kind: 'settings' };
  if (store.kind === 'resource') {
    const id = await app.resources.id(guildId, store.key);
    if (!id) return 'Not set';
    return field.type === 'role' ? `<@&${id}>` : `<#${id}>`;
  }
  if (store.kind === 'voice') {
    const config = await app.tempVoice.getConfig(guildId);
    return config ? String(config[store.field]) : 'Not set up';
  }
  const value = getPath(settings, field.path);
  if (typeof value === 'boolean') return value ? 'Enabled' : 'Disabled';
  if (value === null || value === undefined || value === '') return 'Not set';
  if (field.type === 'role') return `<@&${String(value)}>`;
  return `\`${clip(String(value).replace(/\n/g, ' '), 60)}\``;
}

async function renderHome(app: App, userId: string) {
  void app;
  return {
    embeds: [
      brandEmbed()
        .setTitle('Ocean Settings')
        .setDescription('Choose a module to configure. Changes are saved immediately and never require a restart.')
        .addFields(SETTINGS_SECTIONS.map((section) => ({ name: section.label, value: section.description }))),
    ],
    components: [
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(customId('settings', 'section', userId))
          .setPlaceholder('Choose a module')
          .addOptions(SETTINGS_SECTIONS.map((section) => ({ label: section.label, value: section.id, description: clip(section.description, 100) }))),
      ),
    ],
  };
}

async function renderSection(app: App, guildId: string, sectionId: string, userId: string, notice?: string) {
  const section = sectionById(sectionId);
  if (!section) return renderHome(app, userId);
  const settings = await app.settings.get(guildId);
  const lines = await Promise.all(section.fields.map(async (field) => `**${field.label}:** ${await displayValue(app, guildId, settings, field)}`));
  const embed = brandEmbed()
    .setTitle(`Settings — ${section.label}`)
    .setDescription(clip(`${section.description}\n\n${lines.join('\n')}${notice ? `\n\n${notice}` : ''}`, 4096));
  return {
    embeds: [embed],
    components: [
      new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(customId('settings', 'field', section.id, userId))
          .setPlaceholder('Choose a setting to change')
          .addOptions(section.fields.slice(0, 25).map((field, index) => ({ label: clip(field.label, 100), value: String(index) }))),
      ),
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(customId('settings', 'home', userId)).setLabel('Back').setStyle(ButtonStyle.Secondary),
      ),
    ],
  };
}

/** Opens the private settings panel (from /settings or /ticket settings). */
export async function openSettingsPanel(interaction: ChatInputCommandInteraction<'cached'>, app: App, sectionId?: string): Promise<void> {
  if (!(await app.access.isManagement(interaction.member))) return replyError(interaction, 'Only Management and administrators can change Ocean settings.', 'Access Denied');
  const view = sectionId ? await renderSection(app, interaction.guildId, sectionId, interaction.user.id) : await renderHome(app, interaction.user.id);
  await interaction.reply({ ...view, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
}

/** Re-publishes panels whose look depends on the changed setting. */
async function afterChange(interaction: ComponentInteraction, app: App, path: string): Promise<void> {
  try {
    if (path.startsWith('tickets.panel') && (await app.resources.get(interaction.guildId, 'message:ticket-panel'))) await app.tickets.publishPanel(interaction.guild);
    if (path.startsWith('rules.') && (await app.resources.get(interaction.guildId, 'message:rules'))) await app.rules.publish(interaction.guild);
    if (path.startsWith('statistics.')) app.statistics.schedule(interaction.guild, 1_000);
  } catch (error) {
    app.logger.debug({ err: error }, 'Panel refresh after settings change failed');
  }
}

async function apply(interaction: ComponentInteraction, app: App, section: SectionSpec, field: FieldSpec, value: unknown): Promise<string | null> {
  const store = field.store ?? { kind: 'settings' };
  try {
    if (store.kind === 'resource') {
      await app.resources.set(interaction.guildId, store.key, store.type, String(value));
      if (store.logKinds) await app.logChannels.adopt(interaction.guildId, Object.fromEntries(store.logKinds.map((kind) => [kind, String(value)])));
      if (store.key === 'channel:voice-creator') return 'To move the Create Channel, run `/setup repair` after selecting it.';
    } else if (store.kind === 'voice') {
      const updated = await app.tempVoice.updateSettings(interaction.guildId, { [store.field]: value });
      if (!updated) return 'Temporary voice channels are not set up yet. Run `/auto-setup` first.';
    } else {
      await app.settings.set(interaction.guildId, field.path, value);
      await afterChange(interaction, app, field.path);
    }
    await app.reporter.recordConfigChange(interaction.guild, interaction.user.id, `Setting changed — ${section.label}: ${field.label}`).catch(() => undefined);
    return null;
  } catch (error) {
    if (error instanceof SettingsValidationError) return `Invalid value: ${error.issues.join('; ')}`;
    throw error;
  }
}

function parseInput(field: FieldSpec, raw: string): { ok: true; value: unknown } | { ok: false; error: string } {
  const value = raw.trim();
  switch (field.type) {
    case 'integer': {
      const number = Number(value);
      if (!Number.isInteger(number) || number < (field.min ?? -Infinity) || number > (field.max ?? Infinity)) {
        return { ok: false, error: `Enter a whole number between ${field.min} and ${field.max}.` };
      }
      return { ok: true, value: number };
    }
    case 'color': {
      const color = parseHexColor(value);
      return color === null ? { ok: false, error: 'Enter a hex colour such as #FFFFFF.' } : { ok: true, value: `#${color.toString(16).padStart(6, '0').toUpperCase()}` };
    }
    case 'url':
      if (!value && field.nullable) return { ok: true, value: null };
      return /^https:\/\/\S+$/i.test(value) ? { ok: true, value } : { ok: false, error: 'Enter an HTTPS URL, or leave it empty to remove it.' };
    default:
      return { ok: true, value };
  }
}

/** Interactions of the settings panel. Management access is re-checked on every click. */
export const settingsHandler: ComponentHandler = {
  prefix: 'settings',
  async handle(interaction, app, args) {
    const [action] = args;
    const ownerId = args[args.length - 1];
    if (ownerId !== interaction.user.id) return replyError(interaction, 'This settings panel belongs to someone else. Run /settings to open your own.');
    if (!(await app.access.isManagement(interaction.member))) return replyError(interaction, 'Only Management and administrators can change Ocean settings.', 'Access Denied');
    const update = async (view: Awaited<ReturnType<typeof renderSection>>) => {
      if (interaction.isMessageComponent()) await interaction.update({ ...view, allowedMentions: { parse: [] } });
      else if (interaction.isModalSubmit() && interaction.isFromMessage()) await interaction.update({ ...view, allowedMentions: { parse: [] } });
      else await interaction.reply({ ...view, flags: MessageFlags.Ephemeral });
    };

    if (action === 'home') return update(await renderHome(app, interaction.user.id));
    if (action === 'section' && interaction.isStringSelectMenu()) {
      return update(await renderSection(app, interaction.guildId, interaction.values[0] ?? '', interaction.user.id));
    }

    const section = sectionById(args[1] ?? '');
    if (!section) return replyError(interaction, 'This settings panel is out of date. Run /settings again.');

    if (action === 'field' && interaction.isStringSelectMenu()) {
      const index = Number(interaction.values[0]);
      const field = section.fields[index];
      if (!field) return;
      if (field.type === 'boolean') {
        const settings = await app.settings.get(interaction.guildId);
        const error = await apply(interaction, app, section, field, !getPath(settings, field.path));
        return update(await renderSection(app, interaction.guildId, section.id, interaction.user.id, error ?? `Updated **${field.label}**.`));
      }
      if (field.type === 'select') {
        await interaction.reply({
          content: `Choose a value for **${field.label}**.`,
          components: [
            new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
              new StringSelectMenuBuilder()
                .setCustomId(customId('settings', 'choose', section.id, String(index), interaction.user.id))
                .addOptions((field.options ?? []).map((option) => ({ label: option.toLowerCase(), value: option }))),
            ),
          ],
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      if (field.type === 'channel' || field.type === 'category' || field.type === 'voice') {
        const types = field.type === 'category' ? [ChannelType.GuildCategory] : field.type === 'voice' ? [ChannelType.GuildVoice] : [ChannelType.GuildText];
        await interaction.reply({
          content: `Choose the **${field.label}**.`,
          components: [
            new ActionRowBuilder<ChannelSelectMenuBuilder>().addComponents(
              new ChannelSelectMenuBuilder().setCustomId(customId('settings', 'pick', section.id, String(index), interaction.user.id)).setChannelTypes(types).setMinValues(1).setMaxValues(1),
            ),
          ],
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      if (field.type === 'role') {
        await interaction.reply({
          content: `Choose the **${field.label}**.`,
          components: [
            new ActionRowBuilder<RoleSelectMenuBuilder>().addComponents(
              new RoleSelectMenuBuilder().setCustomId(customId('settings', 'pick', section.id, String(index), interaction.user.id)).setMinValues(1).setMaxValues(1),
            ),
          ],
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      const settings = await app.settings.get(interaction.guildId);
      const current = field.store?.kind === 'voice' ? (await app.tempVoice.getConfig(interaction.guildId))?.[field.store.field] : getPath(settings, field.path);
      const input = new TextInputBuilder()
        .setCustomId('value')
        .setLabel(clip(field.label, 45))
        .setStyle(field.type === 'longtext' ? TextInputStyle.Paragraph : TextInputStyle.Short)
        .setRequired(!field.nullable)
        .setMaxLength(Math.min(field.maxLength ?? 10, 4000));
      if (current !== null && current !== undefined && String(current).length > 0) input.setValue(String(current).slice(0, 4000));
      await interaction.showModal(
        new ModalBuilder()
          .setCustomId(customId('settings', 'modal', section.id, String(index), interaction.user.id))
          .setTitle(clip(section.label, 45))
          .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input)),
      );
      return;
    }

    const field = section.fields[Number(args[2])];
    if (!field) return replyError(interaction, 'This settings panel is out of date. Run /settings again.');
    let value: unknown;
    if (action === 'choose' && interaction.isStringSelectMenu()) value = interaction.values[0];
    else if (action === 'pick' && (interaction.isChannelSelectMenu() || interaction.isRoleSelectMenu())) value = interaction.values[0];
    else if (action === 'modal' && interaction.isModalSubmit()) {
      const parsed = parseInput(field, interaction.fields.getTextInputValue('value'));
      if (!parsed.ok) return replyError(interaction, parsed.error);
      value = parsed.value;
    } else return;

    const error = await apply(interaction, app, section, field, value);
    if (action === 'modal') return update(await renderSection(app, interaction.guildId, section.id, interaction.user.id, error ?? `Updated **${field.label}**.`));
    if (interaction.isMessageComponent()) {
      await interaction.update({
        content: error ?? `Updated **${field.label}**. Reopen the module in the settings panel to see the new value.`,
        components: [],
        allowedMentions: { parse: [] },
      });
    }
  },
};
