import 'dotenv/config';
import { z } from 'zod';

const snowflake = z.string().regex(/^\d{17,20}$/, 'Must be a valid Discord ID');

const optionalSnowflake = z
  .string()
  .optional()
  .transform((value) => (value && value.trim().length > 0 ? value.trim() : undefined))
  .pipe(snowflake.optional());

const flag = (fallback: 'true' | 'false') =>
  z
    .enum(['true', 'false', '1', '0', 'yes', 'no'])
    .default(fallback)
    .transform((value) => value === 'true' || value === '1' || value === 'yes');

const idList = z
  .string()
  .default('')
  .transform((value) =>
    value
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part.length > 0),
  )
  .pipe(z.array(snowflake));

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),

  DISCORD_TOKEN: z.string().min(50, 'DISCORD_TOKEN is missing or invalid'),
  DISCORD_CLIENT_ID: snowflake,
  /** When set, slash commands are deployed to this guild only (instant updates while developing). */
  DEV_GUILD_ID: optionalSnowflake,

  DATABASE_URL: z.string().min(1, 'DATABASE_URL is missing'),

  /** Registers slash commands on every startup (bulk overwrite, idempotent). */
  AUTO_DEPLOY_COMMANDS: flag('true'),

  /**
   * Prefix commands (`.permaban`, `.suspect`, `.pull` …). They need the privileged
   * Message Content intent; when Discord refuses it, Ocean starts without them.
   */
  ENABLE_PREFIX_COMMANDS: flag('true'),
  /** Comma-separated user IDs allowed to use `.permaban` / `.unpermaban`. Empty = nobody. */
  PERMABAN_ALLOWED_USER_IDS: idList,
  /**
   * Comma-separated IDs of Ocean's operators. They are exempt from every sanction:
   * locked rooms, room kick/block, ban/kick/permaban and Auto Guard role stripping.
   */
  BOT_OWNER_IDS: idList,
  /** Must not be `/`, which Discord reserves for slash commands. */
  PREFIX: z
    .string()
    .trim()
    .min(1)
    .max(5)
    .refine((value) => !value.startsWith('/') && !/\s/.test(value), "PREFIX cannot start with '/' or contain spaces")
    .default('.'),
  /**
   * Deletes images, GIFs, files and links posted by users on the suspect list (`.suspect`)
   * MEDIA_CLEANUP_DELAY_SEC after they were posted. Needs the Message Content intent.
   */
  ENABLE_MEDIA_CLEANUP: flag('true'),
  /** Comma-separated channel IDs. Empty = text channels named like "general" / "chat". */
  MEDIA_CLEANUP_CHANNEL_IDS: idList,
  MEDIA_CLEANUP_DELAY_SEC: z.coerce.number().int().min(5).max(3600).default(60),
  /** Logs deleted/edited messages. Requires the privileged Message Content intent. */
  ENABLE_MESSAGE_LOGS: flag('false'),
  /**
   * Reads message content for ticket transcripts, demo link detection and Auto Guard
   * message protection. Requires the privileged Message Content intent.
   */
  ENABLE_MESSAGE_CONTENT: flag('true'),

  /**
   * The privileged Server Members intent: welcome messages, live statistics, boost
   * notices, auto roles and join-raid protection depend on it.
   */
  ENABLE_GUILD_MEMBERS_INTENT: flag('true'),

  /** Monochrome by default; `true` applies the success/error/warning palette to status embeds. */
  OCEAN_SEMANTIC_COLORS: flag('false'),
  /** HTTPS URL of the official Ocean logo used in embed author/footer/thumbnail fields. */
  OCEAN_LOGO_URL: z
    .string()
    .optional()
    .transform((value) => (value && value.trim() ? value.trim() : undefined))
    .pipe(z.string().url().startsWith('https://').optional()),

  /** Port for the HTTP health endpoint. 0 disables it. */
  HEALTH_PORT: z.coerce.number().int().min(0).max(65535).default(0),

  /** How long a gateway event waits for its matching audit log entry before falling back to a fetch. */
  AUDIT_CORRELATION_WINDOW_MS: z.coerce.number().int().min(500).max(30_000).default(2_500),
  /** Max entries requested from the audit log API in fallback fetches. */
  AUDIT_FETCH_LIMIT: z.coerce.number().int().min(1).max(100).default(25),

  COMMAND_COOLDOWN_MS: z.coerce.number().int().min(0).max(60_000).default(3_000),
  LOG_FLUSH_INTERVAL_MS: z.coerce.number().int().min(250).max(60_000).default(2_000),
  /** Concurrent temp-room creations per guild. */
  ROOM_CREATION_CONCURRENCY: z.coerce.number().int().min(1).max(10).default(3),
});

export type Env = z.infer<typeof envSchema>;

/** Variables renamed during the Biri → Ocean migration. The old name is still read when the new one is absent. */
const RENAMED_VARIABLES: Record<string, string> = {
  YARGI_ALLOWED_USER_IDS: 'PERMABAN_ALLOWED_USER_IDS',
};

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const input: NodeJS.ProcessEnv = { ...source };
  for (const [legacy, current] of Object.entries(RENAMED_VARIABLES)) {
    if (input[current] === undefined && input[legacy] !== undefined) input[current] = input[legacy];
  }
  const parsed = envSchema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `  • ${issue.path.join('.') || '(root)'}: ${issue.message}`).join('\n');
    throw new Error(`Invalid environment variables:\n${issues}\nSee .env.example.`);
  }
  return parsed.data;
}
