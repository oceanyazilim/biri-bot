import { z } from 'zod';
import {
  DEFAULT_BOOST,
  DEFAULT_RULES,
  DEFAULT_RULES_FOOTER,
  DEFAULT_RULES_TITLE,
  DEFAULT_TICKET_PANEL,
  DEFAULT_TICKET_WELCOME,
  DEFAULT_WELCOME,
} from './defaults';

export const MODULE_KEYS = [
  'tickets',
  'demoReview',
  'welcome',
  'rules',
  'statistics',
  'voice',
  'moderation',
  'guard',
  'giveaways',
  'boosts',
  'playlists',
  'announcements',
  'logging',
] as const;
export type ModuleKey = (typeof MODULE_KEYS)[number];

export const MODULE_LABELS: Record<ModuleKey, string> = {
  tickets: 'Ticket System',
  demoReview: 'Demo Review',
  welcome: 'Welcome System',
  rules: 'Rules',
  statistics: 'Server Statistics',
  voice: 'Voice Channels',
  moderation: 'Moderation',
  guard: 'Auto Guard',
  giveaways: 'Giveaways',
  boosts: 'Boost Messages',
  playlists: 'Playlists',
  announcements: 'Announcements',
  logging: 'Logging',
};

const hexColor = z
  .string()
  .regex(/^#[0-9a-fA-F]{6}$/, 'Use a hex colour such as #FFFFFF')
  .transform((value) => value.toUpperCase());

const snowflake = z.string().regex(/^\d{17,20}$/);
const httpsUrl = z.string().url().startsWith('https://');
const text = (max: number) => z.string().max(max);

const modulesSchema = z
  .object(Object.fromEntries(MODULE_KEYS.map((key) => [key, z.boolean().default(true)])) as Record<ModuleKey, z.ZodDefault<z.ZodBoolean>>)
  .default({});

export const TICKET_ARCHIVE_MODES = ['archive', 'delete'] as const;
export const AUTOMOD_ACTIONS = ['LOG', 'DELETE', 'TIMEOUT'] as const;
export type AutomodAction = (typeof AUTOMOD_ACTIONS)[number];

export const settingsSchema = z
  .object({
    modules: modulesSchema,
    general: z
      .object({
        embedColor: hexColor.default('#FFFFFF'),
      })
      .default({}),
    tickets: z
      .object({
        maxActivePerUser: z.number().int().min(1).max(10).default(1),
        cooldownSec: z.number().int().min(0).max(86_400).default(60),
        namePattern: text(60)
          .refine((value) => value.includes('{number}'), 'The pattern must contain {number}')
          .default('ticket-{number}'),
        numberPadding: z.number().int().min(1).max(8).default(4),
        archiveMode: z.enum(TICKET_ARCHIVE_MODES).default('archive'),
        supportAccess: z.boolean().default(true),
        moderatorAccess: z.boolean().default(false),
        ownerCanAddMembers: z.boolean().default(true),
        detailsForm: z.boolean().default(true),
        notifyOwnerOnClose: z.boolean().default(true),
        transcriptRetentionDays: z.number().int().min(0).max(3650).default(365),
        maxTranscriptMessages: z.number().int().min(50).max(10_000).default(5_000),
        panel: z
          .object({
            title: text(256).default(DEFAULT_TICKET_PANEL.title),
            description: text(4000).default(DEFAULT_TICKET_PANEL.description),
            footer: text(2048).default(DEFAULT_TICKET_PANEL.footer),
            buttonLabel: text(80).min(1).default(DEFAULT_TICKET_PANEL.buttonLabel),
            buttonEmoji: text(32).default(DEFAULT_TICKET_PANEL.buttonEmoji),
            color: hexColor.default(DEFAULT_TICKET_PANEL.color),
          })
          .default({}),
        welcome: z
          .object({
            title: text(256).default(DEFAULT_TICKET_WELCOME.title),
            description: text(4000).default(DEFAULT_TICKET_WELCOME.description),
            footer: text(2048).default(DEFAULT_TICKET_WELCOME.footer),
          })
          .default({}),
      })
      .default({}),
    demoReview: z
      .object({
        /** Mention the A&R role when a new submission arrives in #demo-review. */
        mentionReviewers: z.boolean().default(false),
      })
      .default({}),
    welcome: z
      .object({
        title: text(256).default(DEFAULT_WELCOME.title),
        description: text(4000).default(DEFAULT_WELCOME.description),
        color: hexColor.default('#FFFFFF'),
        showAvatar: z.boolean().default(true),
        bannerUrl: httpsUrl.nullable().default(null),
        autoRole: z.boolean().default(true),
        leaveMessages: z.boolean().default(false),
        leaveMessage: text(2000).default(DEFAULT_WELCOME.leaveMessage),
        dmNewMembers: z.boolean().default(false),
      })
      .default({}),
    rules: z
      .object({
        title: text(256).min(1).default(DEFAULT_RULES_TITLE),
        content: text(24_000).min(1).default(DEFAULT_RULES),
        footer: text(2048).default(DEFAULT_RULES_FOOTER),
        color: hexColor.default('#FFFFFF'),
        showLogo: z.boolean().default(true),
      })
      .default({}),
    statistics: z
      .object({
        allMembersName: text(90).default('all-members-{count}'),
        membersName: text(90).default('members-{count}'),
        botsName: text(90).default('bots-{count}'),
        reconcileMinutes: z.number().int().min(10).max(1440).default(30),
      })
      .default({}),
    voice: z
      .object({
        nameTemplate: text(90)
          .refine((value) => value.includes('{username}'), 'The template must contain {username}')
          .default("{username}'s Channel"),
      })
      .default({}),
    moderation: z
      .object({
        dmOnAction: z.boolean().default(true),
        confirmBans: z.boolean().default(false),
      })
      .default({}),
    automod: z
      .object({
        enabled: z.boolean().default(true),
        action: z.enum(AUTOMOD_ACTIONS).default('LOG'),
        timeoutSec: z.number().int().min(60).max(86_400).default(600),
        mentionLimit: z.number().int().min(0).max(50).default(6),
        spamMessages: z.number().int().min(0).max(50).default(7),
        spamWindowSec: z.number().int().min(2).max(60).default(5),
        duplicateLimit: z.number().int().min(0).max(20).default(4),
        duplicateWindowSec: z.number().int().min(5).max(600).default(30),
        blockInvites: z.boolean().default(true),
        blockMaliciousLinks: z.boolean().default(true),
        blockedDomains: z.array(z.string().max(253)).max(200).default([]),
        raidJoins: z.number().int().min(0).max(500).default(10),
        raidWindowSec: z.number().int().min(5).max(600).default(30),
        trustedRoleIds: z.array(snowflake).max(50).default([]),
      })
      .default({}),
    boosts: z
      .object({
        title: text(256).default(DEFAULT_BOOST.title),
        description: text(4000).default(DEFAULT_BOOST.description),
        color: hexColor.default('#FFFFFF'),
        boosterRoleId: snowflake.nullable().default(null),
      })
      .default({}),
    logging: z
      .object({
        commandAuditRetentionDays: z.number().int().min(7).max(3650).default(90),
      })
      .default({}),
    /** Name overrides for Ocean-managed channels and roles, keyed by layout key (e.g. `channel:general`). */
    layout: z.record(z.string().max(64), z.string().min(1).max(100)).default({}),
  })
  .default({});

export type GuildSettingsData = z.infer<typeof settingsSchema>;

export function defaultSettings(): GuildSettingsData {
  return settingsSchema.parse({});
}

/**
 * Parses a stored or imported document. Unknown keys are dropped and invalid
 * values fall back to their defaults section by section, so a single bad value
 * never makes a guild unconfigurable.
 */
export function parseSettings(raw: unknown): GuildSettingsData {
  const strict = settingsSchema.safeParse(raw);
  if (strict.success) return strict.data;
  const source = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const repaired: Record<string, unknown> = {};
  const shape = settingsSchema.removeDefault().shape;
  for (const key of Object.keys(shape) as Array<keyof typeof shape>) {
    const section = shape[key].safeParse(source[key]);
    repaired[key] = section.success ? section.data : undefined;
  }
  return settingsSchema.parse(repaired);
}

/** Validates without repairing; used by `/setup import` to report problems instead of silently dropping them. */
export function validateSettings(raw: unknown): { ok: true; data: GuildSettingsData } | { ok: false; issues: string[] } {
  const result = settingsSchema.safeParse(raw);
  if (result.success) return { ok: true, data: result.data };
  return { ok: false, issues: result.error.issues.slice(0, 15).map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`) };
}

/** Reads a dot path from the document. */
export function getPath(data: GuildSettingsData, path: string): unknown {
  return path.split('.').reduce<unknown>((value, key) => (value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined), data);
}

/** Returns a copy of the document with one dot path replaced. */
export function setPath(data: GuildSettingsData, path: string, value: unknown): GuildSettingsData {
  const copy = structuredClone(data) as unknown as Record<string, unknown>;
  const keys = path.split('.');
  let cursor = copy;
  for (const key of keys.slice(0, -1)) {
    const next = cursor[key];
    if (!next || typeof next !== 'object') cursor[key] = {};
    cursor = cursor[key] as Record<string, unknown>;
  }
  const last = keys[keys.length - 1];
  if (last) cursor[last] = value;
  return copy as unknown as GuildSettingsData;
}
