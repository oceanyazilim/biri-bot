import type { Message } from 'discord.js';
import { forgetBans } from '../../commands/moderation/unban';
import type { App } from '../../core/App';
import { isBotOwner } from '../../config/owners';
import { handlePullPrefix, PULL_COMMAND_NAMES } from '../tempVoice/prefixCommands';
import { clip, discordTimestamp, userLabel } from '../../utils/format';
import { brandEmbed, errorEmbed, successEmbed, warningEmbed } from '../logging/embeds';
import type { ModerationAction, ModerationResult } from './ModerationService';
import { parsePrefixCommand, parseUserId } from './prefixParser';

const PREFIX_COOLDOWN_MS = 2_000;
/** Unlisted users are warned at most this often, so the warning cannot be used to spam a channel. */
const DENIED_WARNING_COOLDOWN_MS = 10_000;

export const NOT_ALLOWED_MESSAGE = 'You have not been granted this permission.';

interface PrefixCommand {
  action: ModerationAction | 'LIST';
  usage: string;
  title: string;
}

/** Keys are the lower-cased names produced by the parser. */
export const PREFIX_COMMANDS: Record<string, PrefixCommand> = {
  permaban: { action: 'BAN', usage: 'permaban <ID | @user> [reason]', title: 'User Permanently Banned' },
  unpermaban: { action: 'UNBAN', usage: 'unpermaban <ID | @user> [reason]', title: 'Permaban Lifted' },
  permabans: { action: 'LIST', usage: 'permabans', title: 'Permaban List' },
};

type SuspectAction = 'ADD' | 'REMOVE' | 'LIST';

/** Suspect list: only these users' images/GIFs are removed from the chat channel. */
export const SUSPECT_COMMANDS: Record<string, SuspectAction> = {
  suspect: 'ADD',
  unsuspect: 'REMOVE',
  suspects: 'LIST',
};

const LIST_LIMIT = 25;

/**
 * Handles `.permaban` / `.unpermaban` / `.permabans` and the suspect commands.
 * Only users listed in PERMABAN_ALLOWED_USER_IDS may
 * use them; anyone else gets a (rate-limited) warning. Listed users still need
 * the Ban Members permission, which ModerationService checks. Other prefixed
 * messages are ignored silently.
 */
export async function handlePrefixMessage(app: App, message: Message<true>): Promise<void> {
  const prefix = app.env.PREFIX;
  const parsed = parsePrefixCommand(message.content, prefix);
  if (!parsed) return;
  // Room command: open to every room owner, not limited to the permaban list.
  if (PULL_COMMAND_NAMES.has(parsed.name)) return handlePullPrefix(app, message, parsed.args);
  const command = PREFIX_COMMANDS[parsed.name];
  const suspectAction = SUSPECT_COMMANDS[parsed.name];
  if (!command && !suspectAction) return;
  const label = `${prefix}${parsed.name}`;

  const reply = (embed: ReturnType<typeof errorEmbed>) =>
    message.reply({ embeds: [embed], allowedMentions: { parse: [], repliedUser: false }, failIfNotExists: false }).catch(() => undefined);
  const audit = (success: boolean, options: Record<string, unknown>, errorText: string | null) =>
    app.repos.commandAudit
      .record({
        guildId: message.guildId,
        userId: message.author.id,
        command: label,
        options: JSON.stringify(options),
        success,
        error: errorText ? errorText.slice(0, 500) : null,
      })
      .catch((auditError: unknown) => app.logger.warn({ err: auditError }, 'Could not write command audit record'));

  if (!app.env.PERMABAN_ALLOWED_USER_IDS.includes(message.author.id)) {
    if (app.cooldowns.consume(message.author.id, 'prefix:denied', DENIED_WARNING_COOLDOWN_MS) > 0) return;
    await reply(warningEmbed(NOT_ALLOWED_MESSAGE, 'Unauthorized'));
    await audit(false, { user: parsed.args[0] ?? null }, 'Not on the permaban allow list');
    return;
  }
  if (suspectAction) return handleSuspectCommand(app, message, suspectAction, parsed.args, reply, audit);
  if (!command) return;
  const moderator = message.member ?? (await message.guild.members.fetch(message.author.id).catch(() => null));
  if (!moderator) return;

  if (command.action === 'LIST') {
    const records = await app.yargi.list(message.guildId);
    const lines = records
      .slice(0, LIST_LIMIT)
      .map((r) => `• ${userLabel(r.userId, r.userTag)} — ${clip(r.reason ?? 'No reason', 60)} • ${discordTimestamp(r.createdAt, 'd')}${r.rebanCount > 0 ? ` • re-banned ${r.rebanCount}×` : ''}`);
    const more = records.length > LIST_LIMIT ? `\n…and **${records.length - LIST_LIMIT}** more.` : '';
    await reply(
      brandEmbed()
        .setTitle(`${command.title} (${records.length})`)
        .setDescription(lines.length > 0 ? clip(lines.join('\n') + more, 4000) : 'The permaban list is empty.')
        .setFooter({ text: `Ocean • Listed users are banned again every time until ${prefix}unpermaban` }),
    );
    await audit(true, {}, null);
    return;
  }
  const action = command.action;

  const targetId = parseUserId(parsed.args[0]);
  if (!targetId) {
    await reply(errorEmbed(`Usage: \`${prefix}${command.usage}\`\nThe reason is optional.`, 'Missing or Invalid User'));
    return;
  }
  if (app.cooldowns.consume(message.author.id, `prefix:${parsed.name}`, PREFIX_COOLDOWN_MS) > 0) {
    await reply(errorEmbed('You are going too fast. Please wait a few seconds.'));
    return;
  }
  const reason = parsed.args.slice(1).join(' ').trim();

  let success = false;
  let errorText: string | null = null;
  try {
    forgetBans(message.guildId);
    const request = {
      action,
      guild: message.guild,
      moderator,
      targetId,
      reason: reason ? clip(reason, 400) : null,
      invocationId: message.id,
      command: label,
    };
    let result: ModerationResult;
    if (action === 'UNBAN') {
      // Off the list first, otherwise lifting the ban would trigger an immediate re-ban.
      const released = await app.yargi.release(message.guildId, targetId);
      result = await app.moderation.execute(request);
      if (!result.ok && released) {
        if (result.notBanned) result = { ok: true, message: `${userLabel(targetId, released.userTag)} was removed from the permaban list (they were not banned).` };
        else await app.yargi.restore(released);
      } else if (result.ok && !released) {
        result = { ...result, message: `${result.message}\n*Note: This user was not on the permaban list.*` };
      }
    } else {
      result = await app.moderation.execute(request);
      if (result.ok) {
        const user = await message.guild.client.users.fetch(targetId).catch(() => null);
        await app.yargi.record({ guildId: message.guildId, userId: targetId, userTag: user?.tag ?? null, moderatorId: moderator.id, reason: request.reason });
        result = { ...result, message: `${result.message}\nAdded to the permaban list: they will be banned again on every return until \`${prefix}unpermaban\`.` };
      }
    }
    success = result.ok;
    if (!result.ok) errorText = result.message;
    await reply(result.ok ? successEmbed(result.message, command.title) : errorEmbed(result.message));
  } catch (error) {
    errorText = error instanceof Error ? error.message : String(error);
    app.logger.error({ err: error, guildId: message.guildId, command: label }, 'Prefix command failed');
    await reply(errorEmbed('An unexpected error occurred while running the command.'));
  }

  app.health.increment('commands');
  await audit(success, { user: targetId, reason: reason || null }, errorText);
}

async function handleSuspectCommand(
  app: App,
  message: Message<true>,
  action: SuspectAction,
  args: string[],
  reply: (embed: ReturnType<typeof errorEmbed>) => Promise<unknown>,
  audit: (success: boolean, options: Record<string, unknown>, errorText: string | null) => Promise<unknown>,
): Promise<void> {
  const prefix = app.env.PREFIX;
  const seconds = app.env.MEDIA_CLEANUP_DELAY_SEC;
  const delayText = seconds % 60 === 0 ? `${seconds / 60} minute${seconds === 60 ? '' : 's'}` : `${seconds} seconds`;

  if (action === 'LIST') {
    const records = await app.suspects.list(message.guildId);
    const lines = records
      .slice(0, LIST_LIMIT)
      .map((r) => `• ${userLabel(r.userId, r.userTag)} — ${clip(r.reason ?? 'No reason', 60)} • ${discordTimestamp(r.createdAt, 'd')}`);
    const more = records.length > LIST_LIMIT ? `\n…and **${records.length - LIST_LIMIT}** more.` : '';
    await reply(
      brandEmbed()
        .setTitle(`Suspect List (${records.length})`)
        .setDescription(lines.length > 0 ? clip(lines.join('\n') + more, 4000) : 'The suspect list is empty.')
        .setFooter({ text: `Ocean • Images and GIFs posted in chat by listed users are deleted after ${delayText}` }),
    );
    await audit(true, {}, null);
    return;
  }

  const targetId = parseUserId(args[0]);
  if (!targetId) {
    const usage = action === 'ADD' ? 'suspect <ID | @user> [reason]' : 'unsuspect <ID | @user>';
    await reply(errorEmbed(`Usage: \`${prefix}${usage}\``, 'Missing or Invalid User'));
    return;
  }
  if (app.cooldowns.consume(message.author.id, 'prefix:suspect', PREFIX_COOLDOWN_MS) > 0) {
    await reply(errorEmbed('You are going too fast. Please wait a few seconds.'));
    return;
  }

  try {
    if (action === 'ADD') {
      if (isBotOwner(targetId)) {
        await reply(errorEmbed('I cannot add my owner to the suspect list.'));
        await audit(false, { user: targetId }, 'Bot owner');
        return;
      }
      if (targetId === message.client.user.id) {
        await reply(errorEmbed('I cannot add myself to the suspect list.'));
        return;
      }
      const reason = args.slice(1).join(' ').trim();
      const user = await message.client.users.fetch(targetId).catch(() => null);
      await app.suspects.add({ guildId: message.guildId, userId: targetId, userTag: user?.tag ?? null, moderatorId: message.author.id, reason: reason ? clip(reason, 400) : null });
      await reply(
        successEmbed(
          `${userLabel(targetId, user?.tag ?? null)} was added to the suspect list.\nImages, GIFs, files and links they post in chat will be deleted after **${delayText}**. Use \`${prefix}unsuspect\` to remove them.`,
          'Added to Suspect List',
        ),
      );
      await audit(true, { user: targetId, reason: reason || null }, null);
    } else {
      const removed = await app.suspects.remove(message.guildId, targetId);
      await reply(
        removed
          ? successEmbed(`${userLabel(targetId)} was removed from the suspect list. Their images and GIFs will no longer be deleted.`, 'Removed from Suspect List')
          : warningEmbed(`${userLabel(targetId)} is not on the suspect list.`),
      );
      await audit(removed, { user: targetId }, removed ? null : 'Not on the list');
    }
  } catch (error) {
    app.logger.error({ err: error, guildId: message.guildId }, 'Suspect command failed');
    await reply(errorEmbed('An unexpected error occurred while running the command.'));
    await audit(false, { user: targetId }, error instanceof Error ? error.message : String(error));
  }
  app.health.increment('commands');
}
