import { Events } from 'discord.js';
import { handlePrefixMessage } from '../../modules/moderation/prefixCommands';
import { defineEvent } from '../types';

/** Registered when Discord granted the Message Content intent (or prefix commands / media cleanup are on). */
export default defineEvent({
  name: Events.MessageCreate,
  async execute(app, message) {
    if (!message.inGuild()) return;
    if (app.env.ENABLE_MEDIA_CLEANUP) void app.mediaCleanup.handleMessage(message).catch((error: unknown) => app.logger.warn({ err: error }, 'Media cleanup check failed'));
    if (app.env.ENABLE_MESSAGE_CONTENT) {
      void app.tickets.trackMessage(message).catch((error: unknown) => app.logger.warn({ err: error }, 'Ticket message tracking failed'));
      void app.automod.handleMessage(message).catch((error: unknown) => app.logger.warn({ err: error }, 'Auto Guard message check failed'));
    }
    if (!app.env.ENABLE_PREFIX_COMMANDS || message.author.bot || message.webhookId) return;
    await handlePrefixMessage(app, message);
  },
});
