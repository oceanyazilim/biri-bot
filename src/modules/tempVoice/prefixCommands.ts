import type { Message } from 'discord.js';
import type { App } from '../../core/App';
import { errorEmbed, successEmbed } from '../logging/embeds';
import { parseUserId } from '../moderation/prefixParser';
import { RoomManager } from './RoomManager';

const PULL_COOLDOWN_MS = 3_000;

/** Lower-cased command names (see parsePrefixCommand) that mean `pull`. */
export const PULL_COMMAND_NAMES: ReadonlySet<string> = new Set(['pull']);

/** `.pull <@user | ID>`: the room owner pulls a member from another voice channel into their room. */
export async function handlePullPrefix(app: App, message: Message<true>, args: string[]): Promise<void> {
  const prefix = app.env.PREFIX;
  const reply = (embed: ReturnType<typeof errorEmbed>) =>
    message.reply({ embeds: [embed], allowedMentions: { parse: [], repliedUser: false }, failIfNotExists: false }).catch(() => undefined);

  const targetId = parseUserId(args[0]);
  if (!targetId) {
    await reply(errorEmbed(`Usage: \`${prefix}pull <@user | ID>\`\nThe user must be in another voice channel.`, 'Missing or Invalid User'));
    return;
  }
  if (app.cooldowns.consume(message.author.id, 'prefix:pull', PULL_COOLDOWN_MS) > 0) {
    await reply(errorEmbed('You are going too fast. Please wait a few seconds.'));
    return;
  }
  const actor = message.member ?? (await message.guild.members.fetch(message.author.id).catch(() => null));
  const target = await message.guild.members.fetch(targetId).catch(() => null);
  if (!actor) return;
  if (!target) {
    await reply(errorEmbed('This user was not found in the server.'));
    return;
  }
  const context = app.rooms.resolveOwned(actor);
  const result = RoomManager.isContext(context) ? await app.rooms.pull(context, target) : context;
  await reply(result.ok ? successEmbed(result.message, 'Member Pulled') : errorEmbed(result.message));
  app.health.increment('commands');
  await app.repos.commandAudit
    .record({
      guildId: message.guildId,
      userId: message.author.id,
      command: `${prefix}pull`,
      options: JSON.stringify({ user: targetId }),
      success: result.ok,
      error: result.ok ? null : result.message.slice(0, 500),
    })
    .catch((error: unknown) => app.logger.warn({ err: error }, 'Could not write command audit record'));
}
