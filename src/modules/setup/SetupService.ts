import {
  ChannelType,
  PermissionFlagsBits,
  type CategoryChannel,
  type Guild,
  type GuildBasedChannel,
  type Role,
} from 'discord.js';
import { OCEAN_ROLES, roleKey } from '../../core/permissions/access';
import type { LogStructureKind } from '../../config/constants';
import type { ResourceType } from '../../database/repositories/oceanTypes';
import type { SelfActionRegistry } from '../../services/SelfActionRegistry';
import { KeyedMutex } from '../../utils/async';
import { describeError } from '../../utils/discordErrors';
import type { Logger } from '../../utils/logger';
import type { LogChannelService } from '../logging/LogChannelService';
import type { ResourceService, SettingsService } from '../settings/SettingsService';
import type { GuildSettingsData, ModuleKey } from '../settings/schema';
import { LAYOUT, LAYOUT_ROLES, layoutName, statisticsName, type LayoutCategory, type LayoutChannel } from './layout';
import { buildOverwrites, type RoleIds } from './permissions';

export const SETUP_STEPS = [
  { id: 'roles', label: 'Server roles' },
  { id: 'categories', label: 'Server categories' },
  { id: 'channels', label: 'Community channels' },
  { id: 'statistics', label: 'Server statistics' },
  { id: 'tickets', label: 'Ticket system' },
  { id: 'rules', label: 'Rules and welcome' },
  { id: 'voice', label: 'Voice channels' },
  { id: 'moderation', label: 'Moderation system' },
] as const;
export type SetupStepId = (typeof SETUP_STEPS)[number]['id'];
export type StepStatus = 'pending' | 'running' | 'done' | 'skipped' | 'failed';

export interface SetupProgress {
  steps: Record<SetupStepId, { status: StepStatus; detail?: string }>;
}

export type SetupMode = 'setup' | 'repair' | 'preview';

export interface SetupReport {
  mode: SetupMode;
  created: string[];
  reused: string[];
  planned: string[];
  failed: string[];
  warnings: string[];
  progress: SetupProgress;
}

/** Module-specific work delegated to the services that own it. */
export interface SetupHooks {
  /** Statistics counts used for the initial channel names. */
  memberCounts(guild: Guild): Promise<{ all: number; members: number; bots: number }>;
  publishTicketPanel(guild: Guild): Promise<string>;
  publishRules(guild: Guild): Promise<string>;
  setupVoice(guild: Guild, categoryId: string): Promise<string>;
  setupModeration(guild: Guild, actorId: string): Promise<string>;
}

/** Permissions Ocean needs to build the full layout. Administrator is never required. */
export const REQUIRED_SETUP_PERMISSIONS: ReadonlyArray<[bigint, string]> = [
  [PermissionFlagsBits.ManageChannels, 'Manage Channels'],
  [PermissionFlagsBits.ManageRoles, 'Manage Roles'],
  [PermissionFlagsBits.ViewChannel, 'View Channels'],
  [PermissionFlagsBits.SendMessages, 'Send Messages'],
  [PermissionFlagsBits.EmbedLinks, 'Embed Links'],
  [PermissionFlagsBits.AttachFiles, 'Attach Files'],
  [PermissionFlagsBits.ReadMessageHistory, 'Read Message History'],
  [PermissionFlagsBits.ManageMessages, 'Manage Messages'],
  [PermissionFlagsBits.Connect, 'Connect'],
  [PermissionFlagsBits.MoveMembers, 'Move Members'],
  [PermissionFlagsBits.ViewAuditLog, 'View Audit Log'],
];

/** Removes emoji, separators and decoration so "💬・general" and "General" compare equal. */
export function normalizeName(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}&\s-]/gu, ' ')
    .replace(/[-_]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

const LOG_ADOPTION: Record<string, LogStructureKind[]> = {
  'channel:ticket-logs': ['TICKET'],
  'channel:moderation-logs': ['MODERATION', 'MEMBER', 'GUARD'],
  'channel:server-logs': ['GENERAL', 'CHANNEL', 'ROLE', 'WEBHOOK', 'VOICE', 'MESSAGE'],
  'channel:bot-logs': ['SYSTEM'],
  'category:staff': ['CATEGORY'],
};

/**
 * Builds the record label layout. Idempotent: every resource is looked up by
 * stored ID first, then adopted by name, and only created when missing. Ocean
 * never deletes or modifies unrelated channels, roles or messages.
 */
export class SetupService {
  private readonly mutex = new KeyedMutex();

  constructor(
    private readonly settings: SettingsService,
    private readonly resources: ResourceService,
    private readonly logChannels: LogChannelService,
    private readonly selfActions: SelfActionRegistry,
    private readonly hooks: SetupHooks,
    private readonly logger: Logger,
  ) {}

  missingPermissions(guild: Guild): string[] {
    const me = guild.members.me;
    if (!me) return REQUIRED_SETUP_PERMISSIONS.map(([, label]) => label);
    return REQUIRED_SETUP_PERMISSIONS.filter(([flag]) => !me.permissions.has(flag)).map(([, label]) => label);
  }

  isRunning(guildId: string): boolean {
    return this.mutex.isLocked(`setup:${guildId}`);
  }

  run(guild: Guild, actorId: string, mode: SetupMode, onProgress: (progress: SetupProgress) => Promise<void> | void = () => undefined): Promise<SetupReport> {
    return this.mutex.run(`setup:${guild.id}`, () => this.execute(guild, actorId, mode, onProgress));
  }

  private async execute(guild: Guild, actorId: string, mode: SetupMode, onProgress: (progress: SetupProgress) => Promise<void> | void): Promise<SetupReport> {
    const settings = await this.settings.get(guild.id);
    const progress: SetupProgress = {
      steps: Object.fromEntries(SETUP_STEPS.map((step) => [step.id, { status: 'pending' as StepStatus }])) as SetupProgress['steps'],
    };
    const report: SetupReport = { mode, created: [], reused: [], planned: [], failed: [], warnings: [], progress };
    const ctx: RunContext = { guild, mode, settings, report, usedIds: new Set(), roleIds: {} };

    const step = async (id: SetupStepId, enabled: boolean, task: () => Promise<string | void>) => {
      if (!enabled) {
        progress.steps[id] = { status: 'skipped', detail: 'Module disabled' };
        await onProgress(progress);
        return;
      }
      progress.steps[id] = { status: 'running' };
      await onProgress(progress);
      try {
        const detail = await task();
        progress.steps[id] = { status: 'done', ...(detail ? { detail } : {}) };
      } catch (error) {
        this.logger.warn({ err: error, guildId: guild.id, step: id }, 'Setup step failed');
        progress.steps[id] = { status: 'failed', detail: describeError(error) };
        report.failed.push(`${SETUP_STEPS.find((s) => s.id === id)?.label}: ${describeError(error)}`);
      }
      await onProgress(progress);
    };

    const modules = settings.modules;
    const categories = new Map<string, CategoryChannel | null>();

    await step('roles', true, async () => {
      await this.ensureRoles(ctx);
      return `${OCEAN_ROLES.filter((role) => ctx.roleIds[role]).length} roles ready`;
    });

    await step('categories', true, async () => {
      for (const category of LAYOUT) {
        if (!category.key || !this.categoryEnabled(category, modules)) continue;
        categories.set(category.key, await this.ensureCategory(ctx, category));
      }
    });

    await step('channels', true, async () => {
      for (const category of LAYOUT) {
        if (category.key === 'category:stats' || !this.categoryEnabled(category, modules)) continue;
        const parent = category.key ? (categories.get(category.key) ?? null) : null;
        for (const channel of category.channels) {
          if (channel.module && !modules[channel.module]) continue;
          await this.ensureChannel(ctx, channel, parent);
        }
      }
      if (mode !== 'preview') await this.adoptLogChannels(guild);
    });

    await step('statistics', modules.statistics, async () => {
      const category = categories.get('category:stats') ?? null;
      const counts = await this.hooks.memberCounts(guild);
      const values: Record<string, number> = { 'stat:all': counts.all, 'stat:members': counts.members, 'stat:bots': counts.bots };
      const templates: Record<string, string> = {
        'stat:all': settings.statistics.allMembersName,
        'stat:members': settings.statistics.membersName,
        'stat:bots': settings.statistics.botsName,
      };
      for (const channel of LAYOUT.find((c) => c.key === 'category:stats')?.channels ?? []) {
        await this.ensureChannel(ctx, { ...channel, name: statisticsName(templates[channel.key] ?? channel.name, values[channel.key] ?? 0) }, category, {
          matchPrefix: statisticsName(templates[channel.key] ?? channel.name, 0).replace(/0$/, ''),
        });
      }
      return `${counts.all} members, ${counts.members} humans, ${counts.bots} bots`;
    });

    await step('tickets', modules.tickets && mode !== 'preview', () => this.hooks.publishTicketPanel(guild));
    await step('rules', (modules.rules || modules.welcome) && mode !== 'preview', async () => (modules.rules ? this.hooks.publishRules(guild) : 'Welcome channel ready'));
    await step('voice', modules.voice && mode !== 'preview', async () => {
      const category = categories.get('category:voice');
      if (!category) throw new Error('The voice category is not available');
      return this.hooks.setupVoice(guild, category.id);
    });
    await step('moderation', (modules.moderation || modules.guard) && mode !== 'preview', () => this.hooks.setupModeration(guild, actorId));

    if (mode !== 'preview') {
      await this.assignBotsRole(ctx).catch((error: unknown) => this.logger.debug({ err: error }, 'Bots role assignment skipped'));
      ctx.report.warnings.push(...this.hierarchyWarnings(guild, ctx.roleIds));
    }
    return report;
  }

  private categoryEnabled(category: LayoutCategory, modules: GuildSettingsData['modules']): boolean {
    if (category.module && !modules[category.module]) return false;
    // A category whose channels all belong to disabled modules is not needed.
    if (category.channels.length > 0 && category.channels.every((channel) => channel.module && !modules[channel.module as ModuleKey])) return false;
    return true;
  }

  // ───────────────────────────── roles ─────────────────────────────

  private async ensureRoles(ctx: RunContext): Promise<void> {
    const { guild, mode, settings } = ctx;
    await guild.roles.fetch().catch(() => undefined);
    // Discord creates each new role directly above @everyone, so creating the most
    // privileged role first leaves it highest once the others are added below it.
    const pending: Array<(typeof LAYOUT_ROLES)[number]> = [];
    for (const spec of LAYOUT_ROLES) {
      const stored = await this.resources.id(guild.id, roleKey(spec.role));
      const storedRole = stored ? guild.roles.cache.get(stored) : undefined;
      if (storedRole) {
        ctx.roleIds[spec.role] = storedRole.id;
        ctx.report.reused.push(`@${storedRole.name}`);
        continue;
      }
      const name = layoutName(roleKey(spec.role), spec.name, settings.layout);
      const candidates = new Set([name, spec.name, ...spec.aliases].map(normalizeName));
      const existing = guild.roles.cache.find((role) => role.id !== guild.id && !role.managed && candidates.has(normalizeName(role.name)));
      if (existing) {
        ctx.roleIds[spec.role] = existing.id;
        ctx.report.reused.push(`@${existing.name}`);
        if (mode !== 'preview') await this.resources.set(guild.id, roleKey(spec.role), 'ROLE', existing.id);
        continue;
      }
      pending.push(spec);
    }

    const me = guild.members.me;
    const botPermissions = me?.permissions.bitfield ?? 0n;
    for (const spec of pending) {
      const name = layoutName(roleKey(spec.role), spec.name, settings.layout);
      if (mode === 'preview') {
        ctx.report.planned.push(`Create role @${name}`);
        continue;
      }
      try {
        const role: Role = await guild.roles.create({
          name,
          // A bot can only grant permissions it holds itself.
          permissions: spec.permissions & botPermissions,
          hoist: spec.hoist,
          mentionable: false,
          reason: 'Ocean server setup',
        });
        this.selfActions.register(guild.id, 'ROLE_CREATE', role.id);
        ctx.roleIds[spec.role] = role.id;
        await this.resources.set(guild.id, roleKey(spec.role), 'ROLE', role.id);
        ctx.report.created.push(`@${role.name}`);
        const withheld = spec.permissions & ~botPermissions;
        if (withheld !== 0n) ctx.report.warnings.push(`@${role.name} was created without some permissions Ocean does not hold itself; grant them manually if needed.`);
      } catch (error) {
        ctx.report.failed.push(`Role @${name}: ${describeError(error)}`);
      }
    }
  }

  private async assignBotsRole(ctx: RunContext): Promise<void> {
    const roleId = ctx.roleIds.bots;
    const me = ctx.guild.members.me;
    if (!roleId || !me?.permissions.has(PermissionFlagsBits.ManageRoles)) return;
    const role = ctx.guild.roles.cache.get(roleId);
    if (!role || role.position >= me.roles.highest.position) return;
    const bots = ctx.guild.members.cache.filter((member) => member.user.bot && !member.roles.cache.has(roleId)).first(50);
    for (const bot of bots) await bot.roles.add(roleId, 'Ocean setup: Bots role').catch(() => undefined);
  }

  private hierarchyWarnings(guild: Guild, roleIds: RoleIds): string[] {
    const me = guild.members.me;
    if (!me) return [];
    const top = me.roles.highest.position;
    const blocked = Object.entries(roleIds)
      .map(([, id]) => (id ? guild.roles.cache.get(id) : undefined))
      .filter((role): role is Role => Boolean(role && role.position >= top));
    return blocked.length > 0
      ? [`Ocean's role is below ${blocked.map((role) => `@${role.name}`).join(', ')}. Move the Ocean role above them so it can assign these roles.`]
      : [];
  }

  // ───────────────────────────── channels ─────────────────────────────

  private async fetchStored(guild: Guild, key: string): Promise<GuildBasedChannel | null> {
    const id = await this.resources.id(guild.id, key);
    if (!id) return null;
    return guild.channels.cache.get(id) ?? (await guild.channels.fetch(id).catch(() => null));
  }

  private async ensureCategory(ctx: RunContext, spec: LayoutCategory): Promise<CategoryChannel | null> {
    const { guild, mode, settings } = ctx;
    const key = spec.key as string;
    const name = layoutName(key, spec.name, settings.layout);
    const stored = await this.fetchStored(guild, key);
    if (stored?.type === ChannelType.GuildCategory) {
      ctx.usedIds.add(stored.id);
      ctx.report.reused.push(stored.name);
      return stored;
    }
    const wanted = normalizeName(name);
    const existing = guild.channels.cache.find(
      (channel): channel is CategoryChannel =>
        channel.type === ChannelType.GuildCategory && !ctx.usedIds.has(channel.id) && normalizeName(channel.name) === wanted && this.adoptable(guild, channel, spec.access.type),
    );
    if (existing) {
      ctx.usedIds.add(existing.id);
      ctx.report.reused.push(existing.name);
      if (mode !== 'preview') await this.resources.set(guild.id, key, 'CATEGORY', existing.id);
      return existing;
    }
    if (mode === 'preview') {
      ctx.report.planned.push(`Create category ${name}`);
      return null;
    }
    const category = await guild.channels.create({
      name,
      type: ChannelType.GuildCategory,
      permissionOverwrites: buildOverwrites(guild, spec.access, ctx.roleIds),
      reason: 'Ocean server setup',
    });
    this.selfActions.register(guild.id, 'CHANNEL_CREATE', category.id);
    ctx.usedIds.add(category.id);
    await this.resources.set(guild.id, key, 'CATEGORY', category.id);
    ctx.report.created.push(category.name);
    return category;
  }

  /**
   * Staff channels are only adopted when they are already hidden from @everyone;
   * otherwise Ocean creates its own instead of exposing private records.
   */
  private adoptable(guild: Guild, channel: GuildBasedChannel, access: string): boolean {
    if (access !== 'staff') return true;
    const everyone = guild.roles.everyone;
    return !channel.permissionsFor(everyone)?.has(PermissionFlagsBits.ViewChannel);
  }

  private async ensureChannel(
    ctx: RunContext,
    spec: LayoutChannel,
    parent: CategoryChannel | null,
    options: { matchPrefix?: string } = {},
  ): Promise<void> {
    const { guild, mode, settings } = ctx;
    const isVoice = spec.kind === 'voice';
    const type = isVoice ? ChannelType.GuildVoice : ChannelType.GuildText;
    const resourceType: ResourceType = isVoice ? 'VOICE' : 'TEXT';
    const name = spec.key.startsWith('stat:') ? spec.name : layoutName(spec.key, spec.name, settings.layout);

    const stored = await this.fetchStored(guild, spec.key);
    if (stored && stored.type === type) {
      ctx.usedIds.add(stored.id);
      ctx.report.reused.push(`#${stored.name}`);
      return;
    }

    const wanted = normalizeName(name);
    const existing = guild.channels.cache.find((channel) => {
      if (channel.type !== type || ctx.usedIds.has(channel.id)) return false;
      if (options.matchPrefix ? !channel.name.startsWith(options.matchPrefix) : normalizeName(channel.name) !== wanted) return false;
      if (isVoice && spec.userLimit !== undefined && 'userLimit' in channel && channel.userLimit !== spec.userLimit) return false;
      if (parent && 'parentId' in channel && channel.parentId !== parent.id && spec.access.type !== 'public') return false;
      return this.adoptable(guild, channel, spec.access.type);
    });
    if (existing) {
      ctx.usedIds.add(existing.id);
      ctx.report.reused.push(`#${existing.name}`);
      if (mode !== 'preview') await this.resources.set(guild.id, spec.key, resourceType, existing.id);
      return;
    }
    if (mode === 'preview') {
      ctx.report.planned.push(`Create ${isVoice ? 'voice' : 'text'} channel ${name}${spec.userLimit ? ` [${spec.userLimit}]` : ''}`);
      return;
    }
    try {
      const channel = await guild.channels.create({
        name,
        type,
        parent: parent?.id ?? null,
        ...(spec.topic && !isVoice ? { topic: spec.topic } : {}),
        ...(isVoice && spec.userLimit !== undefined ? { userLimit: spec.userLimit } : {}),
        permissionOverwrites: buildOverwrites(guild, spec.access, ctx.roleIds),
        reason: 'Ocean server setup',
      });
      this.selfActions.register(guild.id, 'CHANNEL_CREATE', channel.id);
      ctx.usedIds.add(channel.id);
      await this.resources.set(guild.id, spec.key, resourceType, channel.id);
      ctx.report.created.push(`#${channel.name}`);
    } catch (error) {
      ctx.report.failed.push(`#${name}: ${describeError(error)}`);
    }
  }

  private async adoptLogChannels(guild: Guild): Promise<void> {
    const mapping: Partial<Record<LogStructureKind, string>> = {};
    for (const [key, kinds] of Object.entries(LOG_ADOPTION)) {
      const id = await this.resources.id(guild.id, key);
      if (!id) continue;
      for (const kind of kinds) mapping[kind] = id;
    }
    await this.logChannels.adopt(guild.id, mapping);
  }

  // ───────────────────────────── status ─────────────────────────────

  /** Lists every tracked resource and whether it still exists. */
  async status(guild: Guild): Promise<{ healthy: string[]; missing: string[]; untracked: string[] }> {
    const healthy: string[] = [];
    const missing: string[] = [];
    const tracked = new Map((await this.resources.list(guild.id)).map((row) => [row.key, row]));
    const check = (key: string, label: string) => {
      const row = tracked.get(key);
      if (!row) return;
      const exists = row.type === 'ROLE' ? guild.roles.cache.has(row.discordId) : row.type === 'MESSAGE' ? true : guild.channels.cache.has(row.discordId);
      (exists ? healthy : missing).push(label);
    };
    for (const spec of LAYOUT_ROLES) check(roleKey(spec.role), `@${spec.name}`);
    for (const category of LAYOUT) {
      if (category.key) check(category.key, category.name);
      for (const channel of category.channels) check(channel.key, channel.key.startsWith('stat:') ? channel.key : channel.name);
    }
    const untracked = LAYOUT.flatMap((c) => c.channels)
      .filter((channel) => !tracked.has(channel.key))
      .map((channel) => (channel.key.startsWith('stat:') ? channel.key : channel.name));
    return { healthy, missing, untracked };
  }

  /** Re-applies Ocean's permission overwrites to the channels it manages (used by `/setup sync`). */
  async syncPermissions(guild: Guild): Promise<{ updated: number; failed: string[] }> {
    const roleIds: RoleIds = {};
    for (const role of OCEAN_ROLES) roleIds[role] = await this.resources.id(guild.id, roleKey(role));
    let updated = 0;
    const failed: string[] = [];
    for (const category of LAYOUT) {
      const entries: Array<{ key: string; access: LayoutCategory['access'] }> = [
        ...(category.key ? [{ key: category.key, access: category.access }] : []),
        ...category.channels.map((channel) => ({ key: channel.key, access: channel.access })),
      ];
      for (const entry of entries) {
        const channel = await this.fetchStored(guild, entry.key);
        if (!channel || !('permissionOverwrites' in channel)) continue;
        try {
          this.selfActions.register(guild.id, 'OVERWRITE_UPDATE', channel.id);
          await channel.permissionOverwrites.set(buildOverwrites(guild, entry.access, roleIds), 'Ocean: permission sync');
          updated++;
        } catch (error) {
          failed.push(`${channel.name}: ${describeError(error)}`);
        }
      }
    }
    return { updated, failed };
  }
}

interface RunContext {
  guild: Guild;
  mode: SetupMode;
  settings: GuildSettingsData;
  report: SetupReport;
  /** Discord IDs already claimed in this run, so two layout entries never adopt the same channel. */
  usedIds: Set<string>;
  roleIds: RoleIds;
}

export function stepIcon(status: StepStatus): string {
  switch (status) {
    case 'done':
      return 'Completed';
    case 'running':
      return 'In progress';
    case 'failed':
      return 'Failed';
    case 'skipped':
      return 'Skipped';
    default:
      return 'Pending';
  }
}
